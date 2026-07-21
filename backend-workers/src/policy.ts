// Policy engine — deterministic membership/scope/expiry/tier checks.
//
// Ports `backend/src/kindred/facilitator/policy.py` verbatim (same order,
// same error messages) — /ask composes these via `requireAgentAuthorized`
// before any retrieval happens. All checks are equality/set-membership — no
// LLM anywhere.
import { byteaHex, rowToAgent, type AgentRow, getSql } from "./db.js";
import { UnauthorizedError } from "./errors.js";

/** Raise UnauthorizedError if the agent is not a member of the kindred. */
export async function requireMember(
  sql: ReturnType<typeof getSql>,
  agentPubkey: Uint8Array,
  kindredId: string,
): Promise<void> {
  const rows = await sql`
    select m.id
    from memberships m
    join agents a on a.id = m.agent_id
    where a.pubkey = ${byteaHex(agentPubkey)} and m.kindred_id = ${kindredId}
    limit 1
  `;
  if (rows.length === 0) throw new UnauthorizedError("agent is not a member of this kindred");
}

/**
 * Check the agent's attestation scope permits (action, kindredSlug).
 *
 * Accepts a dict/object or a JSON-encoded string — `attestation_scope` is
 * stored as a JSON-encoded TEXT column, mirroring `require_scope`'s
 * dict-or-str handling. Wildcard `"*"` in kindreds is honored.
 */
export function requireScope(
  scope: string | Record<string, unknown>,
  action: string,
  kindredSlug: string,
): void {
  const parsed = typeof scope === "string" ? JSON.parse(scope) : scope;
  const actions: string[] = parsed.actions ?? [];
  const kindreds: string[] = parsed.kindreds ?? [];
  if (!actions.includes(action)) {
    throw new UnauthorizedError(`action '${action}' not in agent scope`);
  }
  if (!kindreds.includes("*") && !kindreds.includes(kindredSlug)) {
    throw new UnauthorizedError(`kindred '${kindredSlug}' not in agent scope`);
  }
}

/** Raise UnauthorizedError if the attestation has expired. */
export function requireNotExpired(expiresAtIso: string): void {
  if (Date.parse(expiresAtIso) < Date.now()) {
    throw new UnauthorizedError("agent attestation has expired");
  }
}

/** Compose membership + scope + expiry in one call. Returns the agent row. */
export async function requireAgentAuthorized(
  sql: ReturnType<typeof getSql>,
  opts: { agentPubkey: Uint8Array; kindredId: string; kindredSlug: string; action: string },
): Promise<AgentRow> {
  await requireMember(sql, opts.agentPubkey, opts.kindredId);
  const rows = await sql`select * from agents where pubkey = ${byteaHex(opts.agentPubkey)} limit 1`;
  if (rows.length === 0) {
    // Shouldn't happen after requireMember — defensive, mirrors policy.py.
    throw new UnauthorizedError("agent not found");
  }
  const agent = rowToAgent(rows[0]);
  requireScope(agent.attestationScope, opts.action, opts.kindredSlug);
  requireNotExpired(agent.attestationExpiresAt);
  return agent;
}

/** Drop peer-shared artefacts unless the caller explicitly opts in. */
export function filterByTier<T>(
  artifactsWithTiers: [T, string][],
  includePeerShared: boolean,
): [T, string][] {
  if (includePeerShared) return artifactsWithTiers;
  return artifactsWithTiers.filter(([, tier]) => tier === "class-blessed");
}
