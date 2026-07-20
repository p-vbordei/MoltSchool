import { Hono } from "hono";
import { KindredError, errorStatus } from "./errors.js";
import { mountUsers } from "./routes/users.js";

type RateLimit = any;

export type Env = {
  DATABASE_URL: string;
  OPENAI_API_KEY: string;
  FACILITATOR_SIGNING_KEY_HEX: string;
  EMBEDDING_PROVIDER: string;
  RL_ASK: RateLimit;
  RL_CONTRIBUTE: RateLimit;
  RL_INSTALL: RateLimit;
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

app.get("/healthz", (c) => c.json({ status: "ok" }));
app.route("/v1/users", mountUsers());

// Shared error envelope: `{"error": <ErrorName>, "message": <msg>}`, mirroring
// backend/src/kindred/api/main.py's two exception handlers combined into one.
// A KindredError subclass maps to its status via errorStatus() (NotFound 404
// / Conflict 409 / Validation 400 / Signature 401 / Unauthorized 403 / bare
// KindredError 500). Anything else — a plain thrown Error, e.g. bad hex/
// base64/datetime/pubkey decode — maps to 400 ValidationError, mirroring
// FastAPI's separate bare-`ValueError` handler, not the framework default 500.
// ponytail: this also catches genuine bugs (a stray TypeError) as 400, which
// Python's ValueError-only handler wouldn't — JS has no built-in equivalent
// of that specific split. Upgrade path if it bites: give decode helpers a
// dedicated error class instead of a catch-all here.
app.onError((err, c) => {
  const rid = c.get("requestId") ?? crypto.randomUUID();
  const name = err instanceof KindredError ? err.name : "ValidationError";
  const status = err instanceof KindredError ? errorStatus(err) : 400;
  const res = c.json(
    { error: name, message: err instanceof Error ? err.message : String(err) },
    status as any,
  );
  res.headers.set("x-request-id", rid);
  return res;
});

export default app;
