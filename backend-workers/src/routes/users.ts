// POST /v1/users, GET /v1/users/by-pubkey/{pubkey}, POST /v1/users/{user_id}/agents
//
// Mirrors backend/src/kindred/api/routers/users.py + agents.py (and the
// services/{users,agents}.py they call): same field names, same status codes
// (POST -> 201, GET -> 200), same error types, and — where it's observable —
// the same order of operations, so that when two things are wrong at once
// the same one wins on both backends.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToUser, byteaHex } from "../db.js";
import { strToPubkey, pubkeyToStr, canonicalJson, verify, hexToBytes, rejectHugeIntLiterals } from "../crypto.js";
import { ConflictError, NotFoundError, SignatureError, ValidationError } from "../errors.js";

// Mirrors Python's `datetime.fromisoformat(x).isoformat()` round-trip that
// services/agents.py::register_agent performs on `expires_at` BEFORE
// verifying the owner's signature — the signed preimage is the *re-serialized*
// string, not the literal one the client sent (see task-7-brief.md's critical
// gotcha). Must reproduce Python's rendering byte-for-byte, or a signature
// minted against one backend fails verification on the other.
// ponytail: covers the common forms (date + time, optional seconds/fractional
// seconds/offset, "Z" or "+HH:MM[:SS]") — Python 3.11+'s fromisoformat also
// accepts a few rarer forms (hour-only time, week dates); extend if a real
// client ever needs them.
//
// Fraction group is `\d+` (not `\d{1,6}`): CPython's fromisoformat() accepts
// 7+ fractional digits and *truncates* to microseconds rather than rejecting
// — a `{1,6}` cap would refuse to match at all and throw instead. Offset
// minutes are optional (`(?::?\d{2})?` after the mandatory `\d{2}` hour) since
// CPython also accepts a bare `+HH` offset, defaulting minutes to `:00`.
// Ground-truthed against CPython 3.12 (backend/'s interpreter):
//   fromisoformat('2026-08-19T18:12:19.1234567').isoformat()
//     -> '2026-08-19T18:12:19.123456'  (truncated to 6 digits)
//   fromisoformat('2026-08-19T18:12:19+02').isoformat()
//     -> '2026-08-19T18:12:19+02:00'   (missing minutes default to 00)
const ISO_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?(Z|[+-]\d{2}(?::?\d{2}(?::?\d{2})?)?)?$/;

export function pythonIsoformat(input: string): string {
  const m = ISO_RE.exec(input);
  if (!m) throw new ValidationError(`Invalid isoformat string: ${input}`);
  const [, date, hh, mm, ss, frac, off] = m;
  let out = `${date}T${hh}:${mm}:${ss ?? "00"}`;
  if (frac) {
    const micros = frac.slice(0, 6).padEnd(6, "0");
    if (micros !== "000000") out += `.${micros}`;
  }
  if (off) {
    if (off.toUpperCase() === "Z") {
      out += "+00:00";
    } else {
      const sign = off[0];
      const digits = off.slice(1).replace(/:/g, "");
      const oh = digits.slice(0, 2);
      const om = digits.slice(2, 4) || "00";
      const os = digits.slice(4, 6);
      out += `${sign}${oh}:${om}${os ? `:${os}` : ""}`;
    }
  }
  return out;
}

export function mountUsers() {
  const router = new Hono<{ Bindings: Env }>();

  router.post("/", async (c) => {
    const body = await c.req.json();
    // str_to_pubkey() is evaluated as a call argument to register_user() in
    // the Python router, i.e. before the duplicate-email check — a bad pubkey
    // format wins over a duplicate email when both are true.
    const pubkey = strToPubkey(body.pubkey);

    const sql = getSql(c.env);
    const existing = await sql`select id from users where email = ${body.email} limit 1`;
    if (existing.length > 0) {
      throw new ConflictError(`email already registered: ${body.email}`);
    }

    const id = crypto.randomUUID();
    await sql`
      insert into users (id, email, display_name, pubkey, created_at)
      values (${id}, ${body.email}, ${body.display_name}, ${byteaHex(pubkey)}, ${new Date().toISOString()})
    `;
    return c.json(
      { id, email: body.email, display_name: body.display_name, pubkey: pubkeyToStr(pubkey) },
      201,
    );
  });

  router.get("/by-pubkey/:pubkey", async (c) => {
    const pubkey = strToPubkey(c.req.param("pubkey"));
    const sql = getSql(c.env);
    const rows = await sql`select * from users where pubkey = ${byteaHex(pubkey)} limit 1`;
    if (rows.length === 0) throw new NotFoundError("user not found by pubkey");
    const u = rowToUser(rows[0]);
    // task-SEC4: a pubkey is public, so this lookup has no auth gate — must
    // not leak email (PII) to whoever asks. Mirrors routers/users.py's
    // UserPubkeyOut; POST /v1/users (register) keeps email since that caller
    // is echoing back the email THEY submitted, not looking someone else's up.
    return c.json({ id: u.id, display_name: u.displayName, pubkey: pubkeyToStr(u.pubkey) });
  });

  router.post("/:user_id/agents", async (c) => {
    const userId = c.req.param("user_id");
    // Raw text captured (not c.req.json()) so rejectHugeIntLiterals below can
    // inspect it before JSON.parse silently rounds an oversized integer
    // literal in `scope` — see that function's doc comment in crypto.ts.
    const rawText = await c.req.text();
    const body = JSON.parse(rawText);

    // Same evaluation order as the Python router: agent_pubkey, expires_at,
    // sig are all decoded (as call arguments) before register_agent() runs —
    // a decode failure wins over a 404/401 raised inside the service.
    const agentPubkey = strToPubkey(body.agent_pubkey);
    const expiresAt = pythonIsoformat(body.expires_at);
    // hexToBytes (from @noble/hashes) throws a bare TypeError/RangeError on
    // bad hex — the ValueError-equivalent for a decode failure (mirrors
    // Python's `bytes.fromhex(req.sig)` in agents.py) — rethrow as
    // ValidationError to keep it a 400, not a 500.
    let sig: Uint8Array;
    try {
      sig = hexToBytes(body.sig);
    } catch (e) {
      throw new ValidationError(e instanceof Error ? e.message : String(e));
    }

    const sql = getSql(c.env);
    const ownerRows = await sql`select * from users where id = ${userId} limit 1`;
    if (ownerRows.length === 0) throw new NotFoundError(`user not found: ${userId}`);
    const owner = rowToUser(ownerRows[0]);

    // task-SEC2 fix: scan the raw request text for an out-of-range integer
    // literal ANYWHERE in `scope` before canonicalJson runs — see
    // rejectHugeIntLiterals's doc comment (crypto.ts) for why this can't
    // check the already-parsed `body.scope` object.
    rejectHugeIntLiterals(rawText);
    // Mirrors services/agents.py::register_agent's canonical_json({...}) —
    // note `expires_at` here is the re-serialized form computed above, not
    // body.expires_at verbatim.
    const payload = canonicalJson({
      agent_pubkey: pubkeyToStr(agentPubkey),
      scope: body.scope,
      expires_at: expiresAt,
    });
    if (!(await verify(owner.pubkey, payload, sig))) {
      throw new SignatureError("invalid owner attestation signature");
    }

    const id = crypto.randomUUID();
    await sql`
      insert into agents
        (id, owner_id, pubkey, display_name, attestation_sig, attestation_scope, attestation_expires_at, created_at)
      values
        (${id}, ${userId}, ${byteaHex(agentPubkey)}, ${body.display_name}, ${byteaHex(sig)},
         ${JSON.stringify(body.scope)}, ${expiresAt}, ${new Date().toISOString()})
    `;
    return c.json(
      { id, owner_id: userId, pubkey: pubkeyToStr(agentPubkey), display_name: body.display_name },
      201,
    );
  });

  return router;
}
