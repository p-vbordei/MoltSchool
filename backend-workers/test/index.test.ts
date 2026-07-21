import { env, createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import app, { errorHandler } from "../src/index";
import { ValidationError, NotFoundError } from "../src/errors";

// Finding 1 (T7 review): onError used to map EVERY non-KindredError to 400
// ValidationError, downgrading real server bugs (a stray TypeError, a raw
// Postgres error from the non-atomic register_user select-then-insert race)
// to a client-input error. FastAPI only special-cases ValueError -> 400;
// anything else propagates to a 500. These tests prove the fixed behavior:
// KindredError subclasses still map to their status (400/404/409/401/403),
// and anything else is a genuine 500 — not silently reported as 400.
describe("errorHandler (onError) — non-KindredError vs KindredError", () => {
  it("a stray non-KindredError (TypeError) yields 500, not 400", async () => {
    const testApp = new Hono();
    testApp.get("/boom", () => {
      throw new TypeError("nope");
    });
    testApp.onError(errorHandler);
    const res = await testApp.request("/boom");
    expect(res.status).toBe(500);
    expect(await res.text()).toBe("Internal Server Error");
  });

  it("a KindredError subclass (ValidationError) still yields its mapped 400", async () => {
    const testApp = new Hono();
    testApp.get("/bad", () => {
      throw new ValidationError("bad pubkey");
    });
    testApp.onError(errorHandler);
    const res = await testApp.request("/bad");
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "ValidationError", message: "bad pubkey" });
  });

  it("a different KindredError subclass (NotFoundError) still yields its mapped 404", async () => {
    const testApp = new Hono();
    testApp.get("/missing", () => {
      throw new NotFoundError("user not found");
    });
    testApp.onError(errorHandler);
    const res = await testApp.request("/missing");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "NotFoundError", message: "user not found" });
  });
});

// Exercises the real, currently-reachable production route (not just the
// extracted handler): a malformed JSON body makes `c.req.json()` throw a
// bare SyntaxError before any route/validation logic runs — a genuine
// "stray non-KindredError" a real client can trigger today.
describe("full app: malformed JSON body -> 500 (not 400 ValidationError)", () => {
  it("POST /v1/users with an unparsable body yields 500 with the FastAPI-shaped plain-text body", async () => {
    const ctx = createExecutionContext();
    const res = await app.fetch(
      new Request("http://x/v1/users", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "not json",
      }),
      env,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(await res.text()).toBe("Internal Server Error");
  });
});
