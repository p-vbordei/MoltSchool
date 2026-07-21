// task-SEC: both shared header parsers (kindreds.ts::ownerPubkeyOrUnauthorized,
// memberships.ts::agentPubkeyOrUnauthorized) must reproduce FastAPI's exact
// three-way status split for a required Header(...) dependency:
//   missing header    -> 422, pydantic-shaped RequestValidationError body
//   malformed header  -> 401, raw `{"detail": ...}` body
//   well-formed header -> the parsed pubkey bytes, no Response
// Ground-truthed against a live FastAPI instance (see task-SEC-report.md) —
// these are pure functions of a Hono Context, so exercised directly here
// rather than through a full route + live DB.
import { describe, it, expect } from "vitest";
import { Hono } from "hono";
import { ownerPubkeyOrUnauthorized } from "../src/routes/kindreds";
import { agentPubkeyOrUnauthorized } from "../src/routes/memberships";
import { bytesToHex } from "../src/crypto";

type Parser = (c: any) => Uint8Array | Response;

function buildApp(parse: Parser) {
  const app = new Hono();
  app.post("/t", (c) => {
    const result = parse(c);
    if (result instanceof Response) return result;
    return c.json({ hex: bytesToHex(result) });
  });
  return app;
}

describe.each([
  ["ownerPubkeyOrUnauthorized", ownerPubkeyOrUnauthorized, "x-owner-pubkey"],
  ["agentPubkeyOrUnauthorized", agentPubkeyOrUnauthorized, "x-agent-pubkey"],
] as const)("%s", (_name, parse, headerName) => {
  it("missing header -> 422 with FastAPI's exact validation-error body", async () => {
    const app = buildApp(parse);
    const res = await app.request("/t", { method: "POST" });
    expect(res.status).toBe(422);
    expect(await res.json()).toEqual({
      detail: [{ type: "missing", loc: ["header", headerName], msg: "Field required", input: null }],
    });
  });

  it("malformed header (no ed25519: prefix) -> 401 raw detail body", async () => {
    const app = buildApp(parse);
    const res = await app.request("/t", {
      method: "POST",
      headers: { [headerName]: "not-ed25519-format" },
    });
    expect(res.status).toBe(401);
    const body = (await res.json()) as { detail: unknown };
    expect(body.detail).toEqual(expect.any(String));
  });

  it("well-formed header -> parsed pubkey bytes, not a Response", async () => {
    const app = buildApp(parse);
    const hexPk = "ab".repeat(32);
    const res = await app.request("/t", {
      method: "POST",
      headers: { [headerName]: `ed25519:${hexPk}` },
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ hex: hexPk });
  });
});
