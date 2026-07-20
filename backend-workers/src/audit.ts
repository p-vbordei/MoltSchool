// Live audit log — signed, sequenced, tamper-evident record of every /ask.
//
// Ports `backend/src/kindred/services/audit.py::append_audit`. The signed
// preimage is `canonical_json({kindred_id, seq, action, payload})` (object
// key order is irrelevant — canonicalJson sorts keys itself), signed with
// FACILITATOR_SIGNING_KEY_HEX — both backends share the key, so the preimage
// shape here MUST match audit.py byte-for-byte.
//
// `(kindred_id, seq)` is UNIQUE. Python retries the insert inside a SAVEPOINT
// on IntegrityError; the Neon HTTP driver has no cross-call session, so the
// equivalent here is the same `INSERT ... ON CONFLICT ... RETURNING` retry
// pattern already used for events in src/routes/artifacts.ts::appendEvent.
import { canonicalJson, sign } from "./crypto.js";
import { byteaHex, type getSql } from "./db.js";

const MAX_SEQ_RETRIES = 3;

export interface AuditResult {
  id: string;
  seq: number;
}

export async function appendAudit(
  sql: ReturnType<typeof getSql>,
  opts: {
    kindredId: string;
    agentPubkey: Uint8Array;
    action: string;
    payload: Record<string, unknown>;
    facilitatorSkHex: string;
  },
): Promise<AuditResult> {
  for (let attempt = 0; attempt < MAX_SEQ_RETRIES; attempt++) {
    const seqRows = await sql`select coalesce(max(seq), 0) + 1 as next from audit_log where kindred_id = ${opts.kindredId}`;
    const seq = seqRows[0].next as number;
    const body = canonicalJson({
      kindred_id: opts.kindredId,
      seq,
      action: opts.action,
      payload: opts.payload,
    });
    const sig = await sign(opts.facilitatorSkHex, body);
    const id = crypto.randomUUID();
    const inserted = await sql`
      insert into audit_log (id, kindred_id, agent_pubkey, action, payload, facilitator_sig, seq, created_at)
      values (${id}, ${opts.kindredId}, ${byteaHex(opts.agentPubkey)}, ${opts.action}, ${JSON.stringify(opts.payload)}, ${byteaHex(sig)}, ${seq}, ${new Date().toISOString()})
      on conflict (kindred_id, seq) do nothing
      returning id
    `;
    if (inserted.length > 0) return { id, seq };
  }
  throw new Error(`appendAudit: seq allocation failed after ${MAX_SEQ_RETRIES} attempts for kindred ${opts.kindredId}`);
}

// Ports services/audit.py::append_event — the Event-table (write-ahead log
// for rollback) counterpart to append_audit above, same per-kindred seq
// allocation + retry-on-collision scheme. Originally written inline in
// routes/artifacts.ts (the first caller); moved here — alongside
// append_audit, exactly as services/audit.py keeps both in one module — once
// outcomes.ts/memberships.ts needed it too.
export async function appendEvent(
  sql: ReturnType<typeof getSql>,
  kindredId: string,
  eventType: string,
  payload: unknown,
): Promise<void> {
  for (let attempt = 0; attempt < MAX_SEQ_RETRIES; attempt++) {
    const seqRows = await sql`select coalesce(max(seq), 0) + 1 as next from events where kindred_id = ${kindredId}`;
    const seq = seqRows[0].next;
    const id = crypto.randomUUID();
    const inserted = await sql`
      insert into events (id, kindred_id, seq, event_type, payload, created_at)
      values (${id}, ${kindredId}, ${seq}, ${eventType}, ${JSON.stringify(payload)}, ${new Date().toISOString()})
      on conflict (kindred_id, seq) do nothing
      returning id
    `;
    if (inserted.length > 0) return;
  }
  throw new Error(`appendEvent: seq allocation failed after ${MAX_SEQ_RETRIES} attempts for kindred ${kindredId}`);
}
