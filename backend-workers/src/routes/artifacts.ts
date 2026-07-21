// POST /v1/kindreds/{slug}/artifacts, GET /v1/kindreds/{slug}/artifacts,
// POST /v1/kindreds/{slug}/artifacts/{content_id}/bless
//
// Mirrors backend/src/kindred/api/routers/artifacts.py + routers/blessings.py
// and the services they call (services/artifacts.py::upload_artifact,
// services/blessings.py::add_blessing): same field names, same status codes,
// same error types/messages, and — critically — the same ORDER of validation
// (see upload_artifact's docstring-equivalent comment below), since that
// order decides which error wins when more than one thing is wrong at once.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToArtifact, rowToKindred, byteaHex, type ArtifactRow } from "../db.js";
import {
  strToPubkey,
  hexToBytes,
  bytesToHex,
  verify,
  computeContentId,
  base64Decode,
  rejectHugeIntLiterals,
} from "../crypto.js";
import { ConflictError, NotFoundError, SignatureError, ValidationError } from "../errors.js";
import { appendEvent } from "../audit.js";
import { requireAgentAuthorized } from "../policy.js";
import { agentPubkeyOrUnauthorized } from "./memberships.js";

// --- services/artifacts.py::ALLOWED_TYPES + regexes, copied verbatim -------
const ALLOWED_TYPES = new Set([
  "claude_md", "routine", "skill_ref",
  "repo_ref", "conversation_distilled", "benchmark_ref",
]);

const COMMIT_SHA_RE = /^[0-9a-f]{40}$/;
const SCRIPT_SHA_RE = /^sha256:[0-9a-f]{64}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SUMMARY_MAX = 4096;

function parseJsonBody(body: Uint8Array, typeName: string): Record<string, unknown> {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch (e) {
    throw new ValidationError(`${typeName}: body must be valid UTF-8 JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  let obj: unknown;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    throw new ValidationError(`${typeName}: body must be valid UTF-8 JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (obj === null || typeof obj !== "object" || Array.isArray(obj)) {
    throw new ValidationError(`${typeName}: body must be a JSON object`);
  }
  return obj as Record<string, unknown>;
}

function requireKeys(obj: Record<string, unknown>, required: string[], typeName: string): void {
  const missing = required.filter((k) => !(k in obj)).sort();
  if (missing.length > 0) {
    throw new ValidationError(`${typeName}: missing required body keys: ${missing.join(", ")}`);
  }
}

/** Mirrors services/artifacts.py::_validate_type_specific verbatim — same
 * per-type body/metadata rules, same regexes, same error messages. Runs
 * AFTER the envelope-level body_sha256 check (upload_artifact's step 3). */
export function validateTypeSpecific(metadata: Record<string, unknown>, body: Uint8Array): void {
  const t = metadata.type;
  if (t === "repo_ref") {
    const obj = parseJsonBody(body, "repo_ref");
    requireKeys(obj, ["repo_url", "commit_sha", "summary"], "repo_ref");
    if (typeof obj.repo_url !== "string" || !obj.repo_url.startsWith("https://")) {
      throw new ValidationError("repo_ref: repo_url must be an https:// URL");
    }
    if (typeof obj.commit_sha !== "string" || !COMMIT_SHA_RE.test(obj.commit_sha)) {
      throw new ValidationError("repo_ref: commit_sha must be a 40-char lowercase hex string");
    }
    const summary = obj.summary;
    if (typeof summary !== "string" || summary.trim() === "") {
      throw new ValidationError("repo_ref: summary must be a non-empty string");
    }
    if (summary.length > SUMMARY_MAX) {
      throw new ValidationError(`repo_ref: summary exceeds ${SUMMARY_MAX} chars (got ${summary.length})`);
    }
  } else if (t === "conversation_distilled") {
    const src = metadata.source_audit_id;
    if (typeof src !== "string" || !UUID_RE.test(src)) {
      throw new ValidationError("conversation_distilled: metadata.source_audit_id must be a UUID string");
    }
    if (body.length === 0) {
      throw new ValidationError("conversation_distilled: body must not be empty");
    }
  } else if (t === "benchmark_ref") {
    const obj = parseJsonBody(body, "benchmark_ref");
    requireKeys(obj, ["harness_url", "script_sha256", "last_pass_ts", "runtime_seconds"], "benchmark_ref");
    if (typeof obj.harness_url !== "string" || !obj.harness_url.startsWith("https://")) {
      throw new ValidationError("benchmark_ref: harness_url must be an https:// URL");
    }
    if (typeof obj.script_sha256 !== "string" || !SCRIPT_SHA_RE.test(obj.script_sha256)) {
      throw new ValidationError("benchmark_ref: script_sha256 must match 'sha256:<64-hex>'");
    }
    const rt = obj.runtime_seconds;
    // `typeof rt !== "number"` already excludes JSON booleans (a distinct JS
    // type), matching Python's extra `isinstance(rt, bool)` rejection without
    // needing a separate check.
    if (typeof rt !== "number" || !Number.isInteger(rt) || rt <= 0) {
      throw new ValidationError("benchmark_ref: runtime_seconds must be a positive integer");
    }
  }
}

function hexToBytesOrThrow(hex: string): Uint8Array {
  try {
    return hexToBytes(hex);
  } catch (e) {
    throw new ValidationError(e instanceof Error ? e.message : String(e));
  }
}

async function countBlessings(sql: ReturnType<typeof getSql>, artifactId: string): Promise<number> {
  const rows = await sql`select count(*)::int as n from blessings where artifact_id = ${artifactId}`;
  return rows[0].n as number;
}

function tierFor(blessingsCount: number, blessThreshold: number): string {
  return blessingsCount >= blessThreshold ? "class-blessed" : "peer-shared";
}

function artifactOut(a: ArtifactRow, tier: string, blessingsCount: number, blessThreshold: number) {
  return {
    content_id: a.contentId,
    type: a.type,
    logical_name: a.logicalName,
    tier,
    valid_from: a.validFrom,
    valid_until: a.validUntil,
    outcome_uses: a.outcomeUses,
    outcome_successes: a.outcomeSuccesses,
    blessings_count: blessingsCount,
    bless_threshold: blessThreshold,
  };
}

export function mountArtifacts() {
  const router = new Hono<{ Bindings: Env }>();

  // POST /:slug/artifacts — routers/artifacts.py::upload + services/artifacts.py::upload_artifact.
  router.post("/:slug/artifacts", async (c) => {
    const slug = c.req.param("slug");
    // Raw text captured (not c.req.json()) so rejectHugeIntLiterals below can
    // inspect it before JSON.parse silently rounds an oversized integer
    // literal in `metadata` — see that function's doc comment in crypto.ts.
    const rawText = await c.req.text();
    const req = JSON.parse(rawText);
    const sql = getSql(c.env);

    // Router order: kindred lookup, then body_b64/author_pubkey/author_sig
    // decode (evaluated as call arguments in the Python router, all before
    // upload_artifact's own checks run).
    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    const body = base64Decode(req.body_b64);
    const authorPubkey = strToPubkey(req.author_pubkey);
    if (!k.isPublic) {
      // task-SEC4(a): mirrors FastAPI's require_agent_authorized gate — see
      // routers/artifacts.py::upload for the full rationale. action=
      // "contribute" is the scope action `kin join`'s attestation actually
      // grants; "read" would authorize this WRITE with the wrong grant.
      // Public kindreds: unchanged, self-serve.
      await requireAgentAuthorized(sql, {
        agentPubkey: authorPubkey,
        kindredId: k.id,
        kindredSlug: slug,
        action: "contribute",
      });
    }
    const authorSig = hexToBytesOrThrow(req.author_sig);
    const metadata = req.metadata as Record<string, unknown>;

    // upload_artifact, in order:
    // 1. type must be allowed.
    if (typeof metadata.type !== "string" || !ALLOWED_TYPES.has(metadata.type)) {
      throw new ValidationError(`unsupported type: ${metadata.type}`);
    }
    // 2. body_sha256 must match the RAW BYTES hash (bytes branch of compute_content_id).
    const actualBodyCid = computeContentId(body);
    if (metadata.body_sha256 !== actualBodyCid) {
      throw new ValidationError("body_sha256 mismatch");
    }
    // 3. per-type body/metadata rules.
    validateTypeSpecific(metadata, body);
    // 4. content_id is the CANONICAL-JSON hash of metadata. task-SEC2 fix:
    // scan the raw request text for an out-of-range integer literal ANYWHERE
    // in metadata before computeContentId runs — see rejectHugeIntLiterals's
    // doc comment (crypto.ts) for why this can't check the already-parsed
    // `metadata` object.
    rejectHugeIntLiterals(rawText);
    const cid = computeContentId(metadata);
    // 5. author signs the content_id STRING's UTF-8 bytes, not the metadata object.
    if (!(await verify(authorPubkey, new TextEncoder().encode(cid), authorSig))) {
      throw new SignatureError("invalid author signature on content_id");
    }

    // 6. Idempotency: an existing row with this content_id is returned
    // unchanged (still 201, mirroring the FastAPI route).
    const existingRows = await sql`select * from artifacts where content_id = ${cid} limit 1`;
    let art: ArtifactRow;
    if (existingRows.length > 0) {
      art = rowToArtifact(existingRows[0]);
    } else {
      // 7. content-addressed body store — duplicate puts are no-ops.
      await sql`
        insert into artifact_bodies (content_id, data)
        values (${actualBodyCid}, ${byteaHex(body)})
        on conflict (content_id) do nothing
      `;
      // 8. This backend is lexical-only (see routes/ask.ts, which always
      // calls retrieveTopKLexical) — embedding stays NULL unconditionally,
      // no provider call is made. Embeddings are an opt-in feature on the
      // Python backend only (kindred.embeddings); ponytail: add provider
      // dispatch + an Env field here if this backend ever needs it too.
      const id = crypto.randomUUID();
      const tags = (metadata.tags as string[] | undefined) ?? [];
      const insertedRows = await sql`
        insert into artifacts
          (id, content_id, kindred_id, type, logical_name, author_pubkey, author_sig,
           valid_from, valid_until, tags, outcome_uses, outcome_successes, embedding,
           body_content_id, created_at)
        values
          (${id}, ${cid}, ${k.id}, ${metadata.type}, ${metadata.logical_name},
           ${byteaHex(authorPubkey)}, ${byteaHex(authorSig)},
           ${metadata.valid_from}, ${metadata.valid_until}, ${JSON.stringify(tags)},
           0, 0, null, ${actualBodyCid}, ${new Date().toISOString()})
        returning *
      `;
      art = rowToArtifact(insertedRows[0]);
      // 11. artifact_uploaded event, same payload shape as services/artifacts.py.
      await appendEvent(sql, k.id, "artifact_uploaded", {
        content_id: cid,
        logical_name: metadata.logical_name,
      });
    }

    const blessingsCount = await countBlessings(sql, art.id);
    return c.json(artifactOut(art, tierFor(blessingsCount, k.blessThreshold), blessingsCount, k.blessThreshold), 201);
  });

  // GET /:slug/artifacts — routers/artifacts.py::list_.
  router.get("/:slug/artifacts", async (c) => {
    const slug = c.req.param("slug");
    const sql = getSql(c.env);
    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    // task-SEC3: private kindreds require agent auth exactly like /ask —
    // reuses the same header parser + requireAgentAuthorized composition,
    // no reimplementation. Public kindreds are untouched (no auth at all),
    // matching install.ts's "public kindreds are self-serve" design.
    if (!k.isPublic) {
      const agentPubkey = agentPubkeyOrUnauthorized(c);
      if (agentPubkey instanceof Response) return agentPubkey;
      await requireAgentAuthorized(sql, {
        agentPubkey,
        kindredId: k.id,
        kindredSlug: slug,
        action: "read",
      });
    }

    const rows = await sql`select * from artifacts where kindred_id = ${k.id}`;
    const out = [];
    for (const row of rows) {
      const a = rowToArtifact(row);
      const blessingsCount = await countBlessings(sql, a.id);
      out.push(artifactOut(a, tierFor(blessingsCount, k.blessThreshold), blessingsCount, k.blessThreshold));
    }
    return c.json(out);
  });

  // POST /:slug/artifacts/:contentId/bless — routers/blessings.py::bless +
  // services/blessings.py::add_blessing. `{.+}` lets the colon in
  // "sha256:<hex>" survive Hono's router, mirroring FastAPI's
  // `{content_id:path}`.
  router.post("/:slug/artifacts/:contentId{.+}/bless", async (c) => {
    const slug = c.req.param("slug");
    const contentId = c.req.param("contentId");
    const req = await c.req.json();
    const sql = getSql(c.env);

    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    const artRows = await sql`select * from artifacts where content_id = ${contentId} limit 1`;
    if (artRows.length === 0) throw new NotFoundError(`artifact ${contentId}`);
    const art = rowToArtifact(artRows[0]);

    const signerPubkey = strToPubkey(req.signer_pubkey);
    if (!k.isPublic) {
      // task-SEC4(a): mirrors upload's gate — signer must already be a
      // member of a private kindred. action="contribute" (see
      // routes/artifacts.ts's upload handler for the scope rationale).
      await requireAgentAuthorized(sql, {
        agentPubkey: signerPubkey,
        kindredId: k.id,
        kindredSlug: slug,
        action: "contribute",
      });
    }
    const agentRows = await sql`select id, owner_id from agents where pubkey = ${byteaHex(signerPubkey)} limit 1`;
    if (agentRows.length === 0) throw new NotFoundError("agent not found by pubkey");
    const agentId = agentRows[0].id;
    const sig = hexToBytesOrThrow(req.sig);

    // add_blessing, in order: verify signature over the content_id STRING's
    // UTF-8 bytes, then task-SEC4(b)'s same-account self-bless check, then
    // the (artifact_id, signer_pubkey) unique pair, then insert.
    if (!(await verify(signerPubkey, new TextEncoder().encode(art.contentId), sig))) {
      throw new SignatureError("invalid blessing signature over content_id");
    }

    // task-SEC4(b): no same-account self-blessing, on ALL kindreds (public
    // and private). Compare the OWNING USER of the artifact's author agent
    // against the signer's — not raw pubkeys — so a second agent under the
    // same account can't route around this either. If the author was never
    // registered as an agent, the same "agent not found by pubkey" 404 the
    // signer-lookup above uses propagates here too, rather than silently
    // allowing the bless. Mirrors services/blessings.py::add_blessing.
    const authorAgentRows = await sql`
      select owner_id from agents where pubkey = ${byteaHex(art.authorPubkey)} limit 1
    `;
    if (authorAgentRows.length === 0) throw new NotFoundError("agent not found by pubkey");
    if (authorAgentRows[0].owner_id === agentRows[0].owner_id) {
      throw new ConflictError("cannot bless your own artifact");
    }

    const existing = await sql`
      select id from blessings where artifact_id = ${art.id} and signer_pubkey = ${byteaHex(signerPubkey)} limit 1
    `;
    if (existing.length > 0) throw new ConflictError("already blessed by this signer");

    const blessingId = crypto.randomUUID();
    await sql`
      insert into blessings (id, artifact_id, signer_pubkey, signer_agent_id, sig, created_at)
      values (${blessingId}, ${art.id}, ${byteaHex(signerPubkey)}, ${agentId}, ${byteaHex(sig)}, ${new Date().toISOString()})
    `;
    await appendEvent(sql, art.kindredId, "artifact_blessed", {
      content_id: art.contentId,
      signer_pubkey: bytesToHex(signerPubkey),
    });

    return c.json({ blessing_id: blessingId }, 201);
  });

  return router;
}
