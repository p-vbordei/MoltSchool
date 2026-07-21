// Rate limiting — Workers-only behavior, no FastAPI cross-backend equality
// asserted (contract-tests guards these assertions to the Workers base URL).
//
// backend/src/kindred/api/middleware.py's RateLimitMiddleware keeps its
// buckets as an in-process `dict[(key, action), list[float]]` sliding-window
// log — fine for one long-lived Python process, meaningless for Workers,
// where every request can land on a different isolate with no shared memory.
// The Cloudflare Rate Limiting binding was considered instead of a DB table,
// but its `simple.period` only accepts 10 or 60 seconds — the /contribute
// and /install limits are per-HOUR, not expressible with that binding — so
// this uses a counter table in the same Neon DB both backends already share
// (migration: backend/alembic/versions/0010_rate_limit_counters.py).
//
// ponytail: a fixed window (bucket_key, window_start), not a sliding log —
// simpler (one atomic upsert-and-increment per request, no read-modify-write
// race), at the cost of allowing up to ~2x `limit` through in the worst case
// for a burst that straddles a window boundary. Upgrade to a weighted
// sliding window (extra `prev_count` column) if that ceiling ever matters.
import type { Context, Next } from "hono";
import type { Env } from "./index.js";
import { getSql } from "./db.js";

type RateLimitAction = "ask" | "contribute";

/** Mirrors middleware.py::_classify's path/method rules exactly: the /ask
 * suffix check, the /bless exclusion, and the "4 slashes" contribute-path
 * depth check (POST /v1/kindreds/{slug}/artifacts, not the bless sub-path or
 * the GET list). Pure + exported for unit testing without an env/DB. */
export function classify(
  path: string,
  method: string,
): { action: RateLimitAction; windowSeconds: number } | null {
  if (path.endsWith("/ask")) return { action: "ask", windowSeconds: 60 };
  if (
    method === "POST" &&
    path.includes("/artifacts") &&
    !path.endsWith("/bless") &&
    (path.match(/\//g)?.length ?? 0) === 4
  ) {
    return { action: "contribute", windowSeconds: 3600 };
  }
  return null;
}

/** Mirrors middleware.py::_client_ip's INTENT (identify the caller for the
 * public, unauthenticated /install endpoint) adapted to Workers: there is no
 * direct TCP peer to fall back to here (unlike `request.client.host` under
 * uvicorn), so `cf-connecting-ip` — the edge-verified client IP Cloudflare
 * sets on every request — takes that role instead. */
export function clientIp(c: Context): string {
  const cf = c.req.header("cf-connecting-ip");
  if (cf) return cf;
  const xff = c.req.header("x-forwarded-for");
  if (xff) return xff.split(",")[0].trim();
  return "unknown";
}

function intEnv(v: string | undefined, fallback: number): number {
  const n = v !== undefined ? parseInt(v, 10) : NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

// No eviction otherwise: `rate_limit_counters` gets one permanent row per
// (bucket_key, window_start) that's ever been hit, in a table shared by
// production. 2h is comfortably past the largest window in use (1h,
// contribute/install), so any row this old is dead weight, never a live
// bucket. 1% of requests keeps the table bounded without a scheduled job or
// extra infra.
//
// ponytail: opportunistic probabilistic sweep, not a cron job — a Workers
// Cron Trigger + scheduled handler is the upgrade path if row count ever
// needs a harder guarantee than "small multiple of recently-active buckets".
const SWEEP_PROBABILITY = 0.01;
const SWEEP_MAX_AGE_MS = 2 * 60 * 60 * 1000;

async function sweepOldCounters(sql: ReturnType<typeof getSql>): Promise<void> {
  if (Math.random() >= SWEEP_PROBABILITY) return;
  const cutoff = new Date(Date.now() - SWEEP_MAX_AGE_MS).toISOString();
  await sql`delete from rate_limit_counters where window_start < ${cutoff}`;
}

/** Atomic upsert-and-increment: a single `INSERT ... ON CONFLICT DO UPDATE`
 * is one round trip and race-free under Postgres's row-level locking — no
 * separate check-then-increment step that a concurrent request could win.
 * Returns the post-increment count; the caller allows the request when that
 * count is <= limit (i.e. this is the (limit+1)th hit in the window that
 * first gets denied) — same threshold semantics as middleware.py's
 * `len(bucket) >= limit` pre-check-then-append. */
async function hitAndCount(
  sql: ReturnType<typeof getSql>,
  bucketKey: string,
  windowSeconds: number,
): Promise<number> {
  const windowMs = windowSeconds * 1000;
  const windowStart = new Date(Math.floor(Date.now() / windowMs) * windowMs).toISOString();
  const rows = await sql`
    insert into rate_limit_counters (bucket_key, window_start, count)
    values (${bucketKey}, ${windowStart}, 1)
    on conflict (bucket_key, window_start)
    do update set count = rate_limit_counters.count + 1
    returning count
  `;
  await sweepOldCounters(sql);
  return rows[0].count as number;
}

function rateLimitResponse(c: Context, limit: number, windowSeconds: number): Response {
  // Byte-for-byte match to middleware.py's JSONResponse — a bespoke envelope
  // (`error: "RateLimit"`), NOT the KindredError `{error, message}` shape
  // from src/errors.ts (no RateLimit class exists there on purpose: this
  // response is built directly, bypassing the shared onError handler).
  return c.json({ error: "RateLimit", message: `exceeded ${limit}/${windowSeconds}s` }, 429);
}

export async function rateLimit(c: Context<{ Bindings: Env }>, next: Next): Promise<Response | void> {
  const path = new URL(c.req.url).pathname;
  const method = c.req.method;

  // Public /install endpoint: rate-limit by client IP, no pubkey required —
  // checked first and unconditionally, mirroring dispatch()'s early return.
  if (method === "POST" && path.endsWith("/install")) {
    const limit = intEnv(c.env.RATE_LIMIT_INSTALL_PER_HOUR, 20);
    const count = await hitAndCount(getSql(c.env), `install:${clientIp(c)}`, 3600);
    if (count > limit) return rateLimitResponse(c, limit, 3600);
    return next();
  }

  const pubkey = c.req.header("x-agent-pubkey") || c.req.header("x-owner-pubkey");
  if (!pubkey) return next();

  const cls = classify(path, method);
  if (cls === null) return next();

  const limit =
    cls.action === "ask"
      ? intEnv(c.env.RATE_LIMIT_ASK_PER_MIN, 30)
      : intEnv(c.env.RATE_LIMIT_CONTRIBUTE_PER_HOUR, 10);
  const count = await hitAndCount(getSql(c.env), `${cls.action}:${pubkey}`, cls.windowSeconds);
  if (count > limit) return rateLimitResponse(c, limit, cls.windowSeconds);
  return next();
}
