// POST /v1/ask/outcome — agent reports how useful a prior /ask result was.
//
// Mirrors backend/src/kindred/api/routers/outcomes.py + facilitator/outcomes.py::
// report_outcome, in order (order decides which error wins):
//   1. parse X-Agent-Pubkey (422 missing / 401 malformed — same shared
//      parser ask.ts/health.ts/memberships.ts use).
//   2. audit_id must parse as a UUID -> raw `{"detail": ...}` 400 body (the
//      router's bare `UUID(req.audit_id)` try/except raises HTTPException
//      directly, same wrinkle as ask.ts/memberships.ts's header parsers —
//      NOT the KindredError envelope).
//   3. audit lookup by id -> NotFoundError if missing.
//   4. ownership check: the caller must be the SAME agent that made the
//      original /ask (audit_log.agent_pubkey) -> 403 UnauthorizedError.
//      task-SEC fix: this endpoint previously had NO auth at all — anyone
//      could inflate/deflate outcome_uses/outcome_successes on any
//      artifact, corrupting the provenance/health signals the product is
//      built on.
//   5. result must be a valid OutcomeResult -> ValidationError (checked
//      AFTER the audit/ownership checks above — task-SEC reordered this:
//      an unknown/not-yours audit_id must surface as 404/403, not leak the
//      result-validation error first).
//   6. chosen_content_id, if given, must be in the audit's returned set ->
//      ValidationError.
//   7. bump outcome_uses (+outcome_successes on success/partial) per
//      returned artifact.
//   8. emit an outcome_reported event (services/health.py's four compute
//      functions read this event type back).
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToAuditLog } from "../db.js";
import { appendEvent } from "../audit.js";
import { bytesToHex } from "../crypto.js";
import { NotFoundError, UnauthorizedError, ValidationError } from "../errors.js";
import { agentPubkeyOrUnauthorized } from "./memberships.js";

// facilitator/outcomes.py::OutcomeResult — StrEnum of the four allowed values.
const ALL_RESULTS = new Set(["success", "partial", "fail", "overridden"]);
// facilitator/outcomes.py::SUCCESS_RESULTS — exported for services/health.py's
// port (health.ts) to reuse, exactly as the Python side imports it from
// facilitator/outcomes.py rather than redefining it.
export const SUCCESS_RESULTS = new Set(["success", "partial"]);

// ponytail: accepts only the canonical 8-4-4-4-12 dashed hex shape (same
// regex already used elsewhere in this codebase, e.g. artifacts.ts's
// conversation_distilled UUID check) and always reports Python's
// "badly formed hexadecimal UUID string" message for a rejection. Python's
// `uuid.UUID()` is actually more permissive (dash-optional, braces, urn:
// prefix) and reports a DIFFERENT message ("invalid literal for int() with
// base 16: ...") for right-length-wrong-charset input — narrower than the
// full grammar, but every audit_id this codebase ever mints is the canonical
// dashed lowercase form, and that's the only shape either side's contract
// tests exercise.
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function mountOutcomes() {
  const router = new Hono<{ Bindings: Env }>();

  router.post("/outcome", async (c) => {
    // 1. Parse X-Agent-Pubkey -> 422 missing / 401 malformed.
    const agentPubkey = agentPubkeyOrUnauthorized(c);
    if (agentPubkey instanceof Response) return agentPubkey;

    const body = await c.req.json();

    // 2. audit_id must be a well-formed UUID.
    const auditIdRaw: string = body.audit_id;
    if (typeof auditIdRaw !== "string" || !UUID_RE.test(auditIdRaw)) {
      return c.json({ detail: "badly formed hexadecimal UUID string" }, 400);
    }
    const auditId = auditIdRaw.toLowerCase(); // str(uuid.UUID(...)) canonicalizes to lowercase

    const sql = getSql(c.env);

    // 3. audit lookup.
    const auditRows = await sql`select * from audit_log where id = ${auditId} limit 1`;
    if (auditRows.length === 0) throw new NotFoundError(`audit ${auditId} not found`);
    const audit = rowToAuditLog(auditRows[0]);

    // 4. ownership: only the agent that made the original /ask may report.
    if (bytesToHex(audit.agentPubkey) !== bytesToHex(agentPubkey)) {
      throw new UnauthorizedError("only the asking agent may report an outcome");
    }

    // 5. result must be one of the four OutcomeResult values.
    const result: string = body.result;
    if (!ALL_RESULTS.has(result)) {
      throw new ValidationError(`invalid outcome result: '${result}'`);
    }

    const cids: string[] = (audit.payload.artifact_ids_returned as string[] | undefined) ?? [];

    // 6. chosen_content_id, if given, must be in the returned set.
    const chosenContentId: string | null = body.chosen_content_id ?? null;
    if (chosenContentId !== null && !cids.includes(chosenContentId)) {
      throw new ValidationError(`chosen_content_id '${chosenContentId}' was not in audit's returned set`);
    }

    // 7. bump outcome_uses/outcome_successes per returned artifact.
    const isSuccess = SUCCESS_RESULTS.has(result);
    for (const cid of cids) {
      await sql`
        update artifacts
        set outcome_uses = outcome_uses + 1,
            outcome_successes = outcome_successes + ${isSuccess ? 1 : 0}
        where content_id = ${cid}
      `;
    }

    // 8. emit outcome_reported. rank_of_chosen uses a TRUTHY check on
    // chosen_content_id (mirroring Python's `if chosen_content_id else None`,
    // not `is not None`) — an empty-string chosen_content_id yields null here
    // too, matching the reference exactly.
    await appendEvent(sql, audit.kindredId, "outcome_reported", {
      audit_id: auditId,
      result,
      notes: body.notes ?? "",
      artifact_ids: cids,
      chosen_content_id: chosenContentId,
      rank_of_chosen: chosenContentId ? cids.indexOf(chosenContentId) : null,
    });

    return c.json({ ok: true });
  });

  return router;
}
