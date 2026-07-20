// POST /v1/kindreds/{slug}/ask — RAG retrieve + policy + framing + audit.
//
// Mirrors backend/src/kindred/api/routers/ask.py step for step (its
// docstring lists the exact 9-step flow — order decides which error wins):
//   1. Parse agent pubkey from header
//   2. Resolve kindred by slug
//   3. require_agent_authorized -> membership + scope + expiry
//   4. sanitize_query -> 400 on oversize (raw HTTPException `{"detail": ...}`
//      body — NOT the KindredError envelope, same wrinkle as
//      _parse_agent_pubkey below)
//   5. detect_injection_patterns -> 400 (raw `{"detail": {...}}` body) and
//      audit-log the attempt BEFORE responding
//   6. retrieve_top_k (lexical; validity filter applied inside)
//   7. compute_tier per artefact; filter_by_tier drops peer-shared by default
//   8. frame_artifact + ProvenanceChip per surviving result
//   9. append_audit with facilitator signature
//
// No LLM generation anywhere — the Facilitator only retrieves and frames.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToKindred, rowToArtifact, bytea, type ArtifactRow } from "../db.js";
import { sanitizeQuery, detectInjectionPatterns, frameArtifact } from "../sanitizer.js";
import { retrieveTopKLexical } from "../librarian.js";
import { requireAgentAuthorized, filterByTier } from "../policy.js";
import { appendAudit } from "../audit.js";
import { pubkeyToStr } from "../crypto.js";
import { boundedIntOrValidationError, NotFoundError } from "../errors.js";
import { agentPubkeyOrUnauthorized } from "./memberships.js";

// The index signature is required by librarian.ts's `LexicalRow` constraint
// (db.ts's `ArtifactRow` doesn't declare one) — `unknown` is a safe top type
// so it doesn't loosen any of the named fields below.
type ScorableArtifact = ArtifactRow & { bodyText: string; [key: string]: unknown };

async function countBlessings(sql: ReturnType<typeof getSql>, artifactId: string): Promise<number> {
  const rows = await sql`select count(*)::int as n from blessings where artifact_id = ${artifactId}`;
  return rows[0].n as number;
}

function tierFor(blessingsCount: number, blessThreshold: number): string {
  return blessingsCount >= blessThreshold ? "class-blessed" : "peer-shared";
}

// _success_rate (routers/ask.py): 0.0 when uses == 0, else successes / uses.
function successRate(uses: number, successes: number): number {
  return uses > 0 ? successes / uses : 0;
}

export function mountAsk() {
  const router = new Hono<{ Bindings: Env }>();

  router.post("/:slug/ask", async (c) => {
    // 1. Parse X-Agent-Pubkey -> 401 raw detail body on bad/missing format.
    // Reused from memberships.ts — routers/ask.py's `_parse_agent_pubkey`
    // dependency has the identical shape.
    const agentPubkey = agentPubkeyOrUnauthorized(c);
    if (agentPubkey instanceof Response) return agentPubkey;

    const slug = c.req.param("slug");
    const req = await c.req.json();

    // task-SEC2 fix: AskReq.k is `Field(default=5, ge=1, le=20)` on the
    // Python side — pydantic validates this before the route body (kindred
    // lookup, membership check, ...) ever runs, ground-truthed against a
    // live FastAPI instance: an out-of-range/non-numeric k 422s even against
    // a nonexistent slug. A negative k used to silently underflow
    // Array.slice (dropping a result), a non-numeric one to NaN (empty
    // slice), and an oversized one to leak up to 100 rows past FastAPI's
    // le=20 cap — validated here, in the same position, for the same reason.
    let k = 5;
    if (req.k !== undefined) {
      const result = boundedIntOrValidationError(req.k, "k", { ge: 1, le: 20 });
      if (result instanceof Response) return result;
      k = result;
    }
    const includePeerShared: boolean = req.include_peer_shared ?? false;

    const sql = getSql(c.env);

    // 2. Resolve kindred by slug.
    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const kindred = rowToKindred(kRows[0]);

    // 3. require_agent_authorized: membership -> scope (action="read",
    // wildcard "*" honored) -> expiry. Returned agent is unused, mirroring
    // ask.py's own discarded return value.
    await requireAgentAuthorized(sql, {
      agentPubkey,
      kindredId: kindred.id,
      kindredSlug: slug,
      action: "read",
    });

    // 4. sanitize_query -> 400 on oversize. ask.py catches the bare
    // ValueError and re-raises `HTTPException(400, detail=str(e))` — a raw
    // Starlette body (`{"detail": <string>}`), NOT the KindredError
    // envelope. sanitizeQuery throws a plain Error (not a KindredError), so
    // it must be caught here and turned into that exact raw shape rather
    // than left to fall through to the shared onError (which would 500 it).
    let q: string;
    try {
      q = sanitizeQuery(req.query);
    } catch (e) {
      return c.json({ detail: e instanceof Error ? e.message : String(e) }, 400);
    }

    // 5. detect_injection_patterns -> audit the blocked attempt, THEN 400
    // with `{"detail": {"error": "injection_detected", "patterns": [...]}}`
    // (a dict detail -> FastAPI/Starlette still renders `{"detail": {...}}`,
    // not the KindredError envelope).
    const hits = detectInjectionPatterns(q);
    if (hits.length > 0) {
      const patterns = hits.map((h) => h.pattern);
      await appendAudit(sql, {
        kindredId: kindred.id,
        agentPubkey,
        action: "ask",
        payload: {
          query: q,
          artifact_ids_returned: [],
          scores: [],
          tiers: [],
          k,
          expired_shadow_hits: 0,
          blocked_injection: true,
          patterns,
        },
        facilitatorSkHex: c.env.FACILITATOR_SIGNING_KEY_HEX,
      });
      return c.json({ detail: { error: "injection_detected", patterns } }, 400);
    }

    // 6. Retrieval (lexical) — load the kindred's artifacts, resolve each
    // body from artifact_bodies via body_content_id (same truncation as the
    // Python side: first 1024 raw bytes, decoded leniently), score, honor k.
    const artRows = await sql`select * from artifacts where kindred_id = ${kindred.id}`;
    const lexicalRows: ScorableArtifact[] = [];
    for (const row of artRows) {
      const art = rowToArtifact(row);
      let bodyText = "";
      if (art.bodyContentId) {
        const bodyRows = await sql`select data from artifact_bodies where content_id = ${art.bodyContentId} limit 1`;
        if (bodyRows.length > 0) {
          const bytes = bytea(bodyRows[0].data);
          bodyText = new TextDecoder("utf-8", { fatal: false }).decode(bytes.slice(0, 1024));
        }
      }
      lexicalRows.push({ ...art, bodyText });
    }
    const nowISO = new Date().toISOString();
    const { scored, expiredShadow } = retrieveTopKLexical(lexicalRows, q, k, nowISO, false);

    // 7. Compute tier per artefact alongside score.
    const scoredWithTier: { art: ScorableArtifact; score: number; tier: string }[] = [];
    for (const { row, score } of scored) {
      const blessingsCount = await countBlessings(sql, row.id);
      scoredWithTier.push({ art: row, score, tier: tierFor(blessingsCount, kindred.blessThreshold) });
    }

    // 8. filter_by_tier drops peer-shared unless include_peer_shared is true.
    const filtered = filterByTier(
      scoredWithTier.map((s) => [s, s.tier] as [typeof s, string]),
      includePeerShared,
    ).map(([s]) => s);

    // 9. frame_artifact + ProvenanceChip per surviving result.
    const artifactsOut: { content_id: string; tier: string; framed: string }[] = [];
    const chips: Record<string, unknown>[] = [];
    for (const { art, tier } of filtered) {
      const authorPubkeyStr = pubkeyToStr(art.authorPubkey);
      const content = `${art.logicalName} (${(art.tags ?? []).join(", ")})`;
      const framed = frameArtifact({ contentId: art.contentId, tier, authorPubkey: authorPubkeyStr, content });
      artifactsOut.push({ content_id: art.contentId, tier, framed });
      chips.push({
        content_id: art.contentId,
        logical_name: art.logicalName,
        type: art.type,
        tier,
        author_pubkey: authorPubkeyStr,
        outcome_success_rate: successRate(art.outcomeUses, art.outcomeSuccesses),
        valid_until: art.validUntil,
      });
    }

    // 10. Live audit log of the successful ask.
    const audit = await appendAudit(sql, {
      kindredId: kindred.id,
      agentPubkey,
      action: "ask",
      payload: {
        query: q,
        artifact_ids_returned: filtered.map((s) => s.art.contentId),
        scores: filtered.map((s) => s.score),
        tiers: filtered.map((s) => s.tier),
        k,
        expired_shadow_hits: expiredShadow,
        blocked_injection: false,
      },
      facilitatorSkHex: c.env.FACILITATOR_SIGNING_KEY_HEX,
    });

    return c.json({
      audit_id: audit.id,
      artifacts: artifactsOut,
      provenance: chips,
      blocked_injection: false,
    });
  });

  return router;
}
