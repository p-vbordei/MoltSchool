// POST /v1/users, GET /v1/users/by-pubkey/{pubkey}, POST /v1/users/{user_id}/agents
//
// Mirrors backend/src/kindred/api/routers/users.py + agents.py (and the
// services/{users,agents}.py they call): same field names, same status codes
// (POST -> 201, GET -> 200), same error types, and — where it's observable —
// the same order of operations, so that when two things are wrong at once
// the same one wins on both backends.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToUser } from "../db.js";
import { strToPubkey, pubkeyToStr, canonicalJson, verify, hexToBytes, bytesToHex } from "../crypto.js";
import { ConflictError, NotFoundError, SignatureError } from "../errors.js";

/** Postgres bytea input accepts a `\x`-prefixed hex string regardless of the
 * server's bytea_output setting (verified against the live Neon DB) — used
 * instead of relying on the neon driver's own Buffer-instance detection,
 * which we can't verify without reading its bundled internals. Symmetric
 * with db.ts's `bytea()` reader, which already unpacks this same format. */
function byteaHex(b: Uint8Array): string {
  return "\\x" + bytesToHex(b);
}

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
const ISO_RE =
  /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:[.,](\d{1,6}))?)?(Z|[+-]\d{2}:?\d{2}(?::?\d{2})?)?$/;

export function pythonIsoformat(input: string): string {
  const m = ISO_RE.exec(input);
  if (!m) throw new Error(`Invalid isoformat string: ${input}`);
  const [, date, hh, mm, ss, frac, off] = m;
  let out = `${date}T${hh}:${mm}:${ss ?? "00"}`;
  if (frac) {
    const micros = frac.padEnd(6, "0");
    if (micros !== "000000") out += `.${micros}`;
  }
  if (off) {
    if (off.toUpperCase() === "Z") {
      out += "+00:00";
    } else {
      const sign = off[0];
      const digits = off.slice(1).replace(/:/g, "");
      const oh = digits.slice(0, 2);
      const om = digits.slice(2, 4);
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
    return c.json({ id: u.id, email: u.email, display_name: u.displayName, pubkey: pubkeyToStr(u.pubkey) });
  });

  router.post("/:user_id/agents", async (c) => {
    const userId = c.req.param("user_id");
    const body = await c.req.json();

    // Same evaluation order as the Python router: agent_pubkey, expires_at,
    // sig are all decoded (as call arguments) before register_agent() runs —
    // a decode failure wins over a 404/401 raised inside the service.
    const agentPubkey = strToPubkey(body.agent_pubkey);
    const expiresAt = pythonIsoformat(body.expires_at);
    const sig = hexToBytes(body.sig);

    const sql = getSql(c.env);
    const ownerRows = await sql`select * from users where id = ${userId} limit 1`;
    if (ownerRows.length === 0) throw new NotFoundError(`user not found: ${userId}`);
    const owner = rowToUser(ownerRows[0]);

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
