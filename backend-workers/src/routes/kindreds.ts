// POST /v1/kindreds, GET /v1/kindreds/{slug}, POST /v1/kindreds/{slug}/install,
// POST /v1/kindreds/{slug}/invites
//
// Mirrors backend/src/kindred/api/routers/kindreds.py + routers/invites.py and
// the services they call (services/kindreds.py, services/invites.py): same
// field names, same status codes, same error types/messages, same
// reserved-slug blocklist, same evaluation order, same invite-issuance
// signature preimage.
//
// services/kindreds.py::create_kindred and ::mint_public_install_invite each
// emit an event (kindred_created / public_install_invite_minted) that no HTTP
// response ever surfaces — easy to dismiss as "internal audit trail, not part
// of the contract" (and routers/invites.py's issue_invite genuinely has no
// such call to mirror). But rollback.py replays a kindred's events strictly by
// `seq`, so skipping an event here doesn't just drop an audit trail entry —
// it shifts every LATER event's seq by one relative to FastAPI, silently
// changing what a given up_to_seq reverts on this backend vs. that one. Both
// emitted below for that reason (services/invites.py::issue_invite has no
// such call, so that path needs nothing added).
import { Hono, type Context } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToKindred, byteaHex } from "../db.js";
import { hexToBytes, verify, sign, canonicalJson, tokenUrlsafe, base64Decode } from "../crypto.js";
import {
  boundedIntOrValidationError,
  ConflictError,
  NotFoundError,
  SignatureError,
  UnauthorizedError,
  ValidationError,
} from "../errors.js";
import { appendEvent } from "../audit.js";

// Reserved to prevent day-one impersonation of first-party/trust-authority
// identities. Verbatim copy of services/kindreds.py's RESERVED_SLUGS /
// RESERVED_PREFIXES — exact match OR prefix match (e.g. "anthropic-evil" is
// blocked via the "anthropic-" prefix).
const RESERVED_SLUGS = new Set([
  "kindred",
  "kindred-official",
  "kindred-admin",
  "kindred-security",
  "official",
  "admin",
  "root",
  "system",
  "security",
  "anthropic",
  "sigstore",
]);
const RESERVED_PREFIXES = ["kindred-", "anthropic-", "sigstore-", "official-"];

function isReservedSlug(slug: string): boolean {
  return RESERVED_SLUGS.has(slug) || RESERVED_PREFIXES.some((p) => slug.startsWith(p));
}

const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

const PUBLIC_INSTALL_INVITE_TTL_MS = 15 * 60 * 1000;

// require_owner_pubkey (api/deps.py): a malformed header raises
// HTTPException(401, detail=...) DIRECTLY — Starlette's default handler for
// that renders `{"detail": ...}`, NOT the KindredError envelope (`{error,
// message}`) that the shared onError in index.ts produces. So this returns a
// Response outright instead of throwing, bypassing that envelope entirely.
// A genuinely MISSING header is FastAPI's own Header(...)-required 422 —
// ground-truthed against a live FastAPI instance (`curl` with no header
// yields exactly this pydantic-shaped body) — reproduced verbatim here,
// not just "some 4xx", since task-SEC's contract-tests assert the two
// error cases (missing/malformed) byte-identically on both backends.
export function ownerPubkeyOrUnauthorized(c: Context): Uint8Array | Response {
  const header = c.req.header("x-owner-pubkey");
  if (header === undefined) {
    return c.json(
      { detail: [{ type: "missing", loc: ["header", "x-owner-pubkey"], msg: "Field required", input: null }] },
      422,
    );
  }
  if (!header.startsWith("ed25519:")) {
    return c.json({ detail: "expected ed25519:hex prefix" }, 401);
  }
  try {
    return hexToBytes(header.slice("ed25519:".length));
  } catch (e) {
    return c.json({ detail: e instanceof Error ? e.message : String(e) }, 401);
  }
}

export function mountKindreds() {
  const router = new Hono<{ Bindings: Env }>();

  // POST / (mounted at /v1/kindreds) — routers/kindreds.py::create
  router.post("/", async (c) => {
    const ownerPubkey = ownerPubkeyOrUnauthorized(c);
    if (ownerPubkey instanceof Response) return ownerPubkey;

    const body = await c.req.json();
    const sql = getSql(c.env);

    // task-SEC2 fix: CreateKindredReq.bless_threshold is `Field(ge=1, le=100,
    // default=2)` on the Python side — pydantic validates this as part of
    // FastAPI's request-parsing phase, BEFORE the route body (owner lookup,
    // slug checks, ...) ever runs, ground-truthed against a live FastAPI
    // instance: an out-of-range/non-numeric value 422s even when the owner
    // pubkey doesn't resolve to a real user. Validated here, in the same
    // position, for the same reason.
    let blessThreshold = 2;
    if (body.bless_threshold !== undefined) {
      const result = boundedIntOrValidationError(body.bless_threshold, "bless_threshold", { ge: 1, le: 100 });
      if (result instanceof Response) return result;
      blessThreshold = result;
    }

    // Router order: owner lookup happens BEFORE create_kindred's slug checks.
    const ownerRows = await sql`select id from users where pubkey = ${byteaHex(ownerPubkey)} limit 1`;
    if (ownerRows.length === 0) throw new NotFoundError("user not found by pubkey");
    const ownerId = ownerRows[0].id;

    const slug: string = body.slug;
    // services/kindreds.py::create_kindred order: format -> reserved -> conflict.
    if (!SLUG_RE.test(slug)) throw new ValidationError(`invalid slug: '${slug}'`);
    if (isReservedSlug(slug)) throw new ValidationError(`reserved slug: '${slug}'`);

    const existing = await sql`select id from kindreds where slug = ${slug} limit 1`;
    if (existing.length > 0) throw new ConflictError(`slug exists: ${slug}`);

    const id = crypto.randomUUID();
    const displayName = body.display_name;
    const description = body.description ?? "";
    const isPublic = body.is_public ?? false;
    await sql`
      insert into kindreds (id, slug, display_name, description, created_by, bless_threshold, is_public, created_at)
      values (${id}, ${slug}, ${displayName}, ${description}, ${ownerId}, ${blessThreshold}, ${isPublic}, ${new Date().toISOString()})
    `;
    await appendEvent(sql, id, "kindred_created", { slug, owner: ownerId });
    return c.json(
      {
        id,
        slug,
        display_name: displayName,
        description,
        bless_threshold: blessThreshold,
        is_public: isPublic,
      },
      201,
    );
  });

  // GET /:slug — routers/kindreds.py::get
  router.get("/:slug", async (c) => {
    const slug = c.req.param("slug");
    const sql = getSql(c.env);
    const rows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (rows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(rows[0]);
    return c.json({
      id: k.id,
      slug: k.slug,
      display_name: k.displayName,
      description: k.description,
      bless_threshold: k.blessThreshold,
      is_public: k.isPublic,
    });
  });

  // POST /:slug/install — routers/kindreds.py::install. Private kindreds get
  // a raw 403 HTTPException (`{"detail": ...}`), not the KindredError
  // envelope — see mint_public_install_invite's own (redundant, since the
  // router already checked) is_public guard in services/kindreds.py.
  router.post("/:slug/install", async (c) => {
    const slug = c.req.param("slug");
    const sql = getSql(c.env);
    const rows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (rows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(rows[0]);
    if (!k.isPublic) {
      return c.json({ detail: "kindred is not public" }, 403);
    }

    const token = tokenUrlsafe(32);
    const expiresAt = new Date(Date.now() + PUBLIC_INSTALL_INVITE_TTL_MS);
    const invBody = canonicalJson({
      kindred_id: k.id,
      token,
      expires_at: expiresAt.toISOString(),
      public_install: true,
    });
    const issuerSig = await sign(c.env.FACILITATOR_SIGNING_KEY_HEX, invBody);

    const inviteId = crypto.randomUUID();
    await sql`
      insert into invites (id, kindred_id, issued_by, token, expires_at, max_uses, uses, revoked, issuer_sig, created_at)
      values (${inviteId}, ${k.id}, ${k.createdBy}, ${token}, ${expiresAt.toISOString()}, 1, 0, false, ${byteaHex(issuerSig)}, ${new Date().toISOString()})
    `;
    await appendEvent(sql, k.id, "public_install_invite_minted", { token_prefix: token.slice(0, 8) });

    // request.base_url stripped of its trailing "/" — reproduced from the
    // request's own scheme+host so both backends render the same string for
    // the same incoming request.
    const url = new URL(c.req.url);
    const base = `${url.protocol}//${url.host}`;
    return c.json({
      invite_url: `${base}/k/${slug}?inv=${token}`,
      expires_at: expiresAt.toISOString(),
    });
  });

  // POST /:slug/invites — routers/invites.py::issue
  router.post("/:slug/invites", async (c) => {
    const ownerPubkey = ownerPubkeyOrUnauthorized(c);
    if (ownerPubkey instanceof Response) return ownerPubkey;

    const slug = c.req.param("slug");
    const body = await c.req.json();
    const sql = getSql(c.env);

    // Router order: kindred lookup, THEN owner lookup.
    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    const ownerRows = await sql`select id from users where pubkey = ${byteaHex(ownerPubkey)} limit 1`;
    if (ownerRows.length === 0) throw new NotFoundError("user not found by pubkey");
    const ownerId = ownerRows[0].id;

    // task-SEC2 fix: ownerPubkeyOrUnauthorized only validates the header's
    // FORMAT — it never checked the caller actually owns THIS kindred (an
    // IDOR: any registered user's own pubkey could mint a working invite for
    // ANY kindred's slug, since the signature check below verifies
    // issuer_sig against issuer_pubkey and the attacker supplies both).
    // Mirrors routes/rollback.ts's fix.
    if (k.createdBy !== ownerId) {
      throw new UnauthorizedError("not the owner of this kindred");
    }

    const token = tokenUrlsafe(32);
    const expiresInDays = body.expires_in_days ?? 7;
    const maxUses = body.max_uses ?? 1;
    let issuerSig: Uint8Array;
    try {
      issuerSig = hexToBytes(body.issuer_sig);
    } catch (e) {
      throw new ValidationError(e instanceof Error ? e.message : String(e));
    }
    // services/invites.py::issue_invite verifies over the RAW decoded bytes —
    // no re-canonicalization/re-serialization on the server side (unlike
    // agents.py's expires_at gotcha).
    const invBody = base64Decode(body.inv_body_b64);

    if (!(await verify(ownerPubkey, invBody, issuerSig))) {
      throw new SignatureError("invalid issuer signature on invite body");
    }
    if (token.length < 16) throw new ValidationError("token too short"); // unreachable: server-generated token is always 43 chars

    const expiresAt = new Date(Date.now() + expiresInDays * 86_400_000);
    const inviteId = crypto.randomUUID();
    await sql`
      insert into invites (id, kindred_id, issued_by, token, expires_at, max_uses, uses, revoked, issuer_sig, created_at)
      values (${inviteId}, ${k.id}, ${ownerId}, ${token}, ${expiresAt.toISOString()}, ${maxUses}, 0, false, ${byteaHex(issuerSig)}, ${new Date().toISOString()})
    `;
    return c.json({ token, expires_at: expiresAt.toISOString(), max_uses: maxUses, uses: 0 }, 201);
  });

  return router;
}
