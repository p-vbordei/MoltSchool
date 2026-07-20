// POST /v1/kindreds/{slug}/rollback — owner-authenticated undo of kindred
// state up to a given event seq.
//
// Mirrors backend/src/kindred/api/routers/rollback.py + services/rollback.py::
// rollback_to verbatim, in order:
//   1. parse X-Owner-Pubkey (401 raw detail on malformed/missing header —
//      api/deps.py::require_owner_pubkey only validates the HEADER FORMAT;
//      it does not check the pubkey actually owns this kindred — "dev-mode
//      auth" per its own docstring, and rollback.py discards the parsed
//      value entirely (`_: bytes = Depends(...)`). Reproduced as-is, not
//      "fixed" — this port targets the reference's actual behavior.
//   2. resolve kindred by slug (404).
//   3. revert every event with seq > up_to_seq, NEWEST FIRST: v0 handles
//      artifact_uploaded / artifact_blessed / member_joined (member_left is
//      idempotent-no-op-on-replay); any other event_type (e.g.
//      outcome_reported) is deleted with no state undo — same gap as the
//      Python reference.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToKindred, rowToEvent, byteaHex } from "../db.js";
import { hexToBytes } from "../crypto.js";
import { NotFoundError } from "../errors.js";
import { ownerPubkeyOrUnauthorized } from "./kindreds.js";

export function mountRollback() {
  const router = new Hono<{ Bindings: Env }>();

  router.post("/:slug/rollback", async (c) => {
    const body = await c.req.json();
    const upToSeq: number = body.up_to_seq;

    const ownerPubkey = ownerPubkeyOrUnauthorized(c);
    if (ownerPubkey instanceof Response) return ownerPubkey;
    void ownerPubkey; // parsed for header-format validation only, same as rollback.py's discarded `_`

    const slug = c.req.param("slug");
    const sql = getSql(c.env);

    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    const eventRows = await sql`
      select * from events where kindred_id = ${k.id} and seq > ${upToSeq} order by seq desc
    `;
    for (const row of eventRows) {
      const e = rowToEvent(row);
      if (e.eventType === "artifact_uploaded") {
        const cid = e.payload.content_id;
        await sql`delete from blessings where artifact_id in (select id from artifacts where content_id = ${cid})`;
        await sql`delete from artifacts where content_id = ${cid}`;
      } else if (e.eventType === "artifact_blessed") {
        const cid = e.payload.content_id;
        const signer = byteaHex(hexToBytes(e.payload.signer_pubkey));
        await sql`
          delete from blessings
          where signer_pubkey = ${signer}
            and artifact_id in (select id from artifacts where content_id = ${cid})
        `;
      } else if (e.eventType === "member_joined") {
        const pk = byteaHex(hexToBytes(e.payload.agent_pubkey));
        await sql`
          delete from memberships
          where kindred_id = ${k.id}
            and agent_id in (select id from agents where pubkey = ${pk})
        `;
      }
      // member_left: idempotent no-op on replay. Anything else (e.g.
      // outcome_reported): no state to undo — only the event row is removed,
      // below, same as the Python reference.
      await sql`delete from events where id = ${e.id}`;
    }

    return c.json({ rolled_back_to: upToSeq });
  });

  return router;
}
