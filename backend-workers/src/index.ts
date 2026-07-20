import { Hono, type Context } from "hono";
import { KindredError, errorStatus } from "./errors.js";
import { mountUsers } from "./routes/users.js";
import { mountKindreds } from "./routes/kindreds.js";
import { mountMemberships } from "./routes/memberships.js";
import { mountArtifacts } from "./routes/artifacts.js";
import { mountAsk } from "./routes/ask.js";
import { mountOutcomes } from "./routes/outcomes.js";
import { mountHealth } from "./routes/health.js";
import { mountRollback } from "./routes/rollback.js";
import { rateLimit } from "./ratelimit.js";

export type Env = {
  DATABASE_URL: string;
  OPENAI_API_KEY: string;
  FACILITATOR_SIGNING_KEY_HEX: string;
  EMBEDDING_PROVIDER: string;
  // Same defaults as kindred.config.Settings's rate_limit_* fields — see
  // src/ratelimit.ts. All optional; missing/invalid falls back to that
  // default rather than failing the request.
  RATE_LIMIT_ASK_PER_MIN?: string;
  RATE_LIMIT_CONTRIBUTE_PER_HOUR?: string;
  RATE_LIMIT_INSTALL_PER_HOUR?: string;
};

export type Variables = {
  requestId: string;
};

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

// Request-id middleware: echoes an incoming x-request-id header back on the
// response, generating one (crypto.randomUUID()) when absent — mirrors
// RequestIdMiddleware in backend/src/kindred/api/middleware.py.
app.use("*", async (c, next) => {
  const rid = c.req.header("x-request-id") || crypto.randomUUID();
  c.set("requestId", rid);
  await next();
  c.res.headers.set("x-request-id", rid);
});

// install_middleware (api/middleware.py): RequestIdMiddleware then
// RateLimitMiddleware. Workers-only behavior (see src/ratelimit.ts) — no
// cross-backend equality expected, just the same limits/envelope.
app.use("*", rateLimit);

app.get("/healthz", (c) => c.json({ status: "ok" }));
app.route("/v1/users", mountUsers());
app.route("/v1/kindreds", mountKindreds());
app.route("/v1/kindreds", mountArtifacts());
app.route("/v1/kindreds", mountAsk());
app.route("/v1/kindreds", mountHealth());
app.route("/v1/kindreds", mountRollback());
app.route("/v1/ask", mountOutcomes());
app.route("/v1", mountMemberships());

// Shared error envelope: `{"error": <ErrorName>, "message": <msg>}`, mirroring
// backend/src/kindred/api/main.py's KindredError exception handler. A
// KindredError subclass maps to its status via errorStatus() (NotFound 404 /
// Conflict 409 / Validation 400 / Signature 401 / Unauthorized 403 / bare
// KindredError 500) — this includes decode/parse failures (bad hex/pubkey/
// datetime), since those throw sites now raise ValidationError instead of a
// bare Error (src/crypto.ts, src/db.ts, src/routes/users.ts), matching
// FastAPI's separate bare-`ValueError` handler which also maps to 400.
//
// Anything that is NOT a KindredError is a genuine bug (a stray TypeError,
// a raw Postgres error from a non-atomic insert racing a unique constraint,
// etc.) — mirroring FastAPI, which has no handler for these and lets them
// fall through to Starlette's default. Verified live against backend/ by
// racing two concurrent POST /v1/users with the same email (the non-atomic
// select-then-insert in both backends' register_user): FastAPI returns
// `HTTP/1.1 500`, `content-type: text/plain; charset=utf-8`, body
// `Internal Server Error`. Reproduced status/content-type/body exactly here.
// (One deliberate, harmless divergence: FastAPI's response is missing
// `x-request-id` on this path because the exception there propagates past
// RequestIdMiddleware's header-setting line entirely; Hono's dispatch model
// instead resolves onError into a normal response before the outer request-id
// middleware runs, so it still stamps the header. Keeping it is strictly more
// debuggable and nothing depends on its absence.)
export function errorHandler(err: unknown, c: Context): Response {
  if (!(err instanceof KindredError)) {
    return new Response("Internal Server Error", {
      status: 500,
      headers: { "content-type": "text/plain; charset=utf-8" },
    });
  }
  const rid = c.get("requestId") ?? crypto.randomUUID();
  const res = c.json({ error: err.name, message: err.message }, errorStatus(err) as any);
  res.headers.set("x-request-id", rid);
  return res;
}

app.onError(errorHandler);

export default app;
