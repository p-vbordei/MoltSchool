// GET /v1/kindreds/{slug}/health — network-health indicators.
//
// Mirrors backend/src/kindred/api/routers/network_health.py +
// services/health.py's four compute functions, faithfully — including the
// float arithmetic (rates/percentiles), which is the one place this port
// legitimately produces non-integer numbers. Read-only aggregation over
// audit_log/events/artifacts/blessings; never exposes agent pubkeys or query
// text, only counts and percentiles — safe as a member-only (not owner-only)
// endpoint.
import { Hono } from "hono";
import type { Env } from "../index.js";
import { getSql, rowToKindred, bytea, byteaHex, jsonColumn } from "../db.js";
import { requireAgentAuthorized } from "../policy.js";
import { NotFoundError } from "../errors.js";
import { agentPubkeyOrUnauthorized } from "./memberships.js";
import { SUCCESS_RESULTS } from "./outcomes.js";

type Sql = ReturnType<typeof getSql>;

// services/health.py::_percentile's `round(q * (n - 1))` uses Python's
// round-half-to-even (banker's rounding) — JS's Math.round rounds half AWAY
// from zero (toward +Infinity for positive numbers), which silently picks a
// different index whenever that product lands on an exact .5 (e.g. n=6,
// q=0.5 -> round(2.5): Python keeps 2 (nearest even), Math.round gives 3).
// q and (n-1) are both plain doubles computed identically in both languages,
// so reproducing Python's tie-breaking rule here — not just "some rounding"
// — is what keeps p50/p90 selection identical across backends.
function pyRoundToEven(x: number): number {
  const floor = Math.floor(x);
  const diff = x - floor;
  if (diff < 0.5) return floor;
  if (diff > 0.5) return floor + 1;
  return floor % 2 === 0 ? floor : floor + 1; // exact tie -> nearest even
}

// services/health.py::_percentile verbatim: null on an empty sample,
// otherwise the ordered[idx] pick above — no interpolation.
function percentile(values: number[], q: number): number | null {
  if (values.length === 0) return null;
  const ordered = [...values].sort((a, b) => a - b);
  const idx = Math.max(0, Math.min(ordered.length - 1, pyRoundToEven(q * (ordered.length - 1))));
  return ordered[idx];
}

function secondsBetween(laterIso: string, earlierIso: string): number {
  return (new Date(laterIso).getTime() - new Date(earlierIso).getTime()) / 1000;
}

// services/health.py::compute_retrieval_utility
async function computeRetrievalUtility(sql: Sql, kindredId: string) {
  const askRows = await sql`select payload from audit_log where kindred_id = ${kindredId} and action = 'ask'`;
  let totalAsks = 0;
  for (const row of askRows) {
    const payload = jsonColumn<Record<string, any>>(row.payload);
    if (!payload.blocked_injection) totalAsks++;
  }

  const outcomeRows = await sql`select payload from events where kindred_id = ${kindredId} and event_type = 'outcome_reported'`;
  const outcomes = outcomeRows.map((r: any) => jsonColumn<Record<string, any>>(r.payload));

  const successes = outcomes.filter((o) => SUCCESS_RESULTS.has(o.result));
  const ranks: number[] = successes
    .map((o) => o.rank_of_chosen)
    .filter((r): r is number => r !== null && r !== undefined);

  return {
    total_asks: totalAsks,
    total_outcomes: outcomes.length,
    success_rate: outcomes.length ? successes.length / outcomes.length : 0.0,
    mean_rank_of_chosen: ranks.length ? ranks.reduce((a, b) => a + b, 0) / ranks.length : 0.0,
    top1_precision: ranks.length ? ranks.filter((r) => r === 0).length / ranks.length : 0.0,
  };
}

// services/health.py::compute_ttfur
async function computeTtfur(sql: Sql, kindredId: string) {
  const memberRows = await sql`
    select m.created_at as member_created_at, a.pubkey as pubkey
    from memberships m join agents a on a.id = m.agent_id
    where m.kindred_id = ${kindredId}
  `;

  const outcomeEventRows = await sql`
    select payload, created_at from events
    where kindred_id = ${kindredId} and event_type = 'outcome_reported'
    order by created_at asc
  `;
  const outcomeEvents = outcomeEventRows.map((r: any) => ({
    payload: jsonColumn<Record<string, any>>(r.payload),
    createdAt: new Date(r.created_at).toISOString(),
  }));

  const deltas: number[] = [];
  for (const m of memberRows) {
    const pubkeyHex = byteaHex(bytea(m.pubkey));
    const askRows = await sql`
      select id from audit_log
      where kindred_id = ${kindredId} and agent_pubkey = ${pubkeyHex} and action = 'ask'
    `;
    if (askRows.length === 0) continue;
    const askIds = new Set(askRows.map((r: any) => String(r.id)));

    let firstSuccessAt: string | null = null;
    for (const e of outcomeEvents) {
      if (SUCCESS_RESULTS.has(e.payload.result) && askIds.has(e.payload.audit_id)) {
        firstSuccessAt = e.createdAt;
        break;
      }
    }
    if (firstSuccessAt === null) continue;

    const delta = secondsBetween(firstSuccessAt, new Date(m.member_created_at).toISOString());
    if (delta >= 0) deltas.push(delta);
  }

  return {
    sample_size: deltas.length,
    p50_seconds: percentile(deltas, 0.5),
    p90_seconds: percentile(deltas, 0.9),
  };
}

// services/health.py::compute_trust_propagation
async function computeTrustPropagation(sql: Sql, kindredId: string, threshold: number) {
  const artifactRows = await sql`select id, created_at from artifacts where kindred_id = ${kindredId}`;
  const deltas: number[] = [];
  for (const art of artifactRows) {
    const blessingRows = await sql`
      select created_at from blessings where artifact_id = ${art.id} order by created_at asc
    `;
    if (blessingRows.length < threshold) continue;
    const nth = blessingRows[threshold - 1]; // threshold is always >= 1 (schema: ge=1)
    const delta = secondsBetween(
      new Date(nth.created_at).toISOString(),
      new Date(art.created_at).toISOString(),
    );
    if (delta >= 0) deltas.push(delta);
  }

  return {
    promoted_artifacts: deltas.length,
    p50_seconds: percentile(deltas, 0.5),
    p90_seconds: percentile(deltas, 0.9),
  };
}

// services/health.py::compute_staleness_cost
async function computeStalenessCost(sql: Sql, kindredId: string) {
  const now = Date.now();
  const cutoff = new Date(now - 7 * 86_400_000).toISOString();
  const soon = new Date(now + 7 * 86_400_000).getTime();

  const recentAskRows = await sql`
    select payload from audit_log
    where kindred_id = ${kindredId} and action = 'ask' and created_at >= ${cutoff}
  `;
  const recentAsks = recentAskRows.map((r: any) => jsonColumn<Record<string, any>>(r.payload));

  let shadowHits = 0;
  const allCids = new Set<string>();
  for (const a of recentAsks) {
    shadowHits += a.expired_shadow_hits ?? 0;
    for (const cid of (a.artifact_ids_returned as string[] | undefined) ?? []) allCids.add(cid);
  }

  // Fetch every artifact's valid_until once (kindreds are small in practice)
  // rather than binding `allCids` as an IN-list array parameter through the
  // Neon HTTP driver's tagged-template interface — same result, since only
  // entries actually present in allCids are ever looked up below.
  const validUntilByCid = new Map<string, number>();
  if (allCids.size > 0) {
    const artRows = await sql`select content_id, valid_until from artifacts where kindred_id = ${kindredId}`;
    for (const r of artRows) {
      if (allCids.has(r.content_id)) validUntilByCid.set(r.content_id, new Date(r.valid_until).getTime());
    }
  }

  let expiringSoonHits = 0;
  for (const a of recentAsks) {
    const cids: string[] = (a.artifact_ids_returned as string[] | undefined) ?? [];
    if (cids.length === 0) continue;
    if (cids.some((cid) => validUntilByCid.has(cid) && validUntilByCid.get(cid)! <= soon)) {
      expiringSoonHits++;
    }
  }

  return {
    shadow_hits_last_7d: shadowHits,
    expiring_soon_hits_last_7d: expiringSoonHits,
  };
}

export function mountHealth() {
  const router = new Hono<{ Bindings: Env }>();

  // routers/network_health.py::health, in order:
  //   1. parse X-Agent-Pubkey (401 raw detail on bad format — same
  //      `_parse_agent_pubkey` shape as ask.py/memberships.py, so this
  //      reuses agentPubkeyOrUnauthorized instead of re-implementing it).
  //   2. resolve kindred by slug (404).
  //   3. require_agent_authorized: membership -> scope -> expiry (403).
  //   4. compute the four indicators.
  router.get("/:slug/health", async (c) => {
    const agentPubkey = agentPubkeyOrUnauthorized(c);
    if (agentPubkey instanceof Response) return agentPubkey;

    const slug = c.req.param("slug");
    const sql = getSql(c.env);

    const kRows = await sql`select * from kindreds where slug = ${slug} limit 1`;
    if (kRows.length === 0) throw new NotFoundError(`kindred not found: ${slug}`);
    const k = rowToKindred(kRows[0]);

    await requireAgentAuthorized(sql, {
      agentPubkey,
      kindredId: k.id,
      kindredSlug: slug,
      action: "read",
    });

    const retrievalUtility = await computeRetrievalUtility(sql, k.id);
    const ttfur = await computeTtfur(sql, k.id);
    const trustPropagation = await computeTrustPropagation(sql, k.id, k.blessThreshold);
    const stalenessCost = await computeStalenessCost(sql, k.id);

    return c.json({
      kindred_slug: slug,
      generated_at: new Date().toISOString(),
      retrieval_utility: retrievalUtility,
      ttfur,
      trust_propagation: trustPropagation,
      staleness_cost: stalenessCost,
    });
  });

  return router;
}

export { percentile, pyRoundToEven };
