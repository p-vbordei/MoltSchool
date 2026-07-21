// POST /v1/join, POST /v1/kindreds/{slug}/leave
//
// Mirrors backend/src/kindred/api/routers/memberships.py + services/memberships.py.
// Critical ordering (see test_invite_expired_rejected in
// tests/unit/test_services_invites_memberships.py): join_kindred checks
// invite usability (revoked/expired/exhausted) BEFORE verifying the agent's
// accept signature — a garbage accept_sig on an expired invite still raises
// the expiry ValidationError, not a SignatureError.
import { Hono, type Context } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToInvite, byteaHex } from "../db.js";
import { strToPubkey, hexToBytes, bytesToHex, verify, base64Decode } from "../crypto.js";
import { NotFoundError, SignatureError, ValidationError } from "../errors.js";
import { appendEvent } from "../audit.js";

// _parse_agent_pubkey (routers/memberships.py, ask.py, network_health.py,
// outcomes.py): malformed header -> 401 with FastAPI's raw HTTPException
// body (`{"detail": ...}`), same divergence from the KindredError envelope
// as kindreds.ts's ownerPubkeyOrUnauthorized. A genuinely MISSING header is
// FastAPI's own Header(...)-required 422 — ground-truthed against a live
// FastAPI instance, reproduced verbatim (see that file's comment for the
// full rationale). Exported — ask.ts/health.ts/outcomes.ts all reuse this
// instead of re-implementing it.
export function agentPubkeyOrUnauthorized(c: Context): Uint8Array | Response {
  const header = c.req.header("x-agent-pubkey");
  if (header === undefined) {
    return c.json(
      { detail: [{ type: "missing", loc: ["header", "x-agent-pubkey"], msg: "Field required", input: null }] },
      422,
    );
  }
  try {
    return strToPubkey(header);
  } catch (e) {
    return c.json({ detail: e instanceof Error ? e.message : String(e) }, 401);
  }
}

export function mountMemberships() {
  const router = new Hono<{ Bindings: Env }>();

  // POST /join (mounted at /v1) — routers/memberships.py::join
  router.post("/join", async (c) => {
    const body = await c.req.json();
    // Same left-to-right evaluation order as the Python router's
    // join_kindred(...) call arguments: agent_pubkey, accept_sig,
    // accept_body_b64 are all decoded before the service logic runs.
    const agentPubkey = strToPubkey(body.agent_pubkey);
    let acceptSig: Uint8Array;
    try {
      acceptSig = hexToBytes(body.accept_sig);
    } catch (e) {
      throw new ValidationError(e instanceof Error ? e.message : String(e));
    }
    const acceptBody = base64Decode(body.accept_body_b64);

    const sql = getSql(c.env);
    const invRows = await sql`select * from invites where token = ${body.token} limit 1`;
    if (invRows.length === 0) throw new NotFoundError("invite not found");
    const inv = rowToInvite(invRows[0]);

    // assert_invite_usable, in order: revoked -> expired -> exhausted.
    if (inv.revoked) throw new ValidationError("invite revoked");
    if (new Date(inv.expiresAt).getTime() < Date.now()) throw new ValidationError("invite expired");
    if (inv.uses >= inv.maxUses) throw new ValidationError("invite exhausted");

    if (!(await verify(agentPubkey, acceptBody, acceptSig))) {
      throw new SignatureError("invalid accept signature");
    }

    const agentRows = await sql`select id from agents where pubkey = ${byteaHex(agentPubkey)} limit 1`;
    if (agentRows.length === 0) throw new NotFoundError("agent not found by pubkey");
    const agentId = agentRows[0].id;

    const membershipId = crypto.randomUUID();
    await sql`
      insert into memberships (id, agent_id, kindred_id, invite_sig, accept_sig, created_at)
      values (${membershipId}, ${agentId}, ${inv.kindredId}, ${byteaHex(inv.issuerSig)}, ${byteaHex(acceptSig)}, ${new Date().toISOString()})
    `;
    await sql`update invites set uses = uses + 1 where id = ${inv.id}`;
    // services/memberships.py::join_kindred emits this AFTER the insert —
    // services/rollback.py::rollback_to replays it to undo a join, so this
    // isn't just an audit trail: without it, rolling back past a join leaves
    // the membership row in place on this backend but not on FastAPI's.
    await appendEvent(sql, inv.kindredId, "member_joined", { agent_pubkey: bytesToHex(agentPubkey) });

    return c.json({ membership_id: membershipId, kindred_id: inv.kindredId }, 201);
  });

  // POST /kindreds/:slug/leave (mounted at /v1) — routers/memberships.py::leave
  router.post("/kindreds/:slug/leave", async (c) => {
    const agentPubkey = agentPubkeyOrUnauthorized(c);
    if (agentPubkey instanceof Response) return agentPubkey;

    const slug = c.req.param("slug");
    const sql = getSql(c.env);

    const kRows = await sql`select id from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const kindredId = kRows[0].id;

    const agentRows = await sql`select id from agents where pubkey = ${byteaHex(agentPubkey)} limit 1`;
    if (agentRows.length === 0) throw new NotFoundError("agent not found by pubkey");
    const agentId = agentRows[0].id;

    // leave_kindred deletes unconditionally (no rowcount check) — leaving a
    // kindred you're not a member of is a no-op 200, not an error.
    await sql`delete from memberships where agent_id = ${agentId} and kindred_id = ${kindredId}`;
    // rollback_to treats member_left as an idempotent no-op on replay, but
    // still needs the event ROW present to walk past — same reasoning as
    // member_joined above.
    await appendEvent(sql, kindredId, "member_left", { agent_pubkey: bytesToHex(agentPubkey) });
    return c.json({ ok: true });
  });

  return router;
}
