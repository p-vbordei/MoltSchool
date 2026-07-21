import { describe, it, expect } from "vitest";
import { requireScope, requireNotExpired, filterByTier } from "../src/policy";
import { UnauthorizedError } from "../src/errors";

// Mirrors backend/src/kindred/facilitator/policy.py's pure checks (no DB) —
// same order, same error messages.
describe("requireScope", () => {
  it("passes when action + exact kindred slug are both in scope", () => {
    expect(() =>
      requireScope({ actions: ["read", "contribute"], kindreds: ["k1", "k2"] }, "read", "k1"),
    ).not.toThrow();
  });

  it("honors the '*' wildcard for kindreds", () => {
    expect(() =>
      requireScope({ actions: ["read"], kindreds: ["*"] }, "read", "any-slug-at-all"),
    ).not.toThrow();
  });

  it("accepts a JSON-encoded string scope (attestation_scope column shape)", () => {
    const scope = JSON.stringify({ actions: ["read"], kindreds: ["*"] });
    expect(() => requireScope(scope, "read", "k1")).not.toThrow();
  });

  it("rejects an action missing from scope, with the exact ground-truthed message", () => {
    expect(() => requireScope({ actions: ["contribute"], kindreds: ["*"] }, "read", "k1")).toThrow(
      UnauthorizedError,
    );
    expect(() => requireScope({ actions: ["contribute"], kindreds: ["*"] }, "read", "k1")).toThrow(
      "action 'read' not in agent scope",
    );
  });

  it("rejects a kindred slug not in scope and not covered by wildcard", () => {
    expect(() => requireScope({ actions: ["read"], kindreds: ["other"] }, "read", "k1")).toThrow(
      "kindred 'k1' not in agent scope",
    );
  });

  it("checks action BEFORE kindred (order matters when both are wrong)", () => {
    expect(() => requireScope({ actions: [], kindreds: [] }, "read", "k1")).toThrow(
      "action 'read' not in agent scope",
    );
  });

  it("treats missing actions/kindreds keys as empty (no throw on well-formed but sparse scope)", () => {
    expect(() => requireScope({}, "read", "k1")).toThrow("action 'read' not in agent scope");
  });
});

describe("requireNotExpired", () => {
  it("passes for a future expiry", () => {
    expect(() => requireNotExpired("2999-01-01T00:00:00Z")).not.toThrow();
  });

  it("throws UnauthorizedError for a past expiry", () => {
    expect(() => requireNotExpired("2000-01-01T00:00:00Z")).toThrow(UnauthorizedError);
    expect(() => requireNotExpired("2000-01-01T00:00:00Z")).toThrow(
      "agent attestation has expired",
    );
  });
});

describe("filterByTier", () => {
  const rows: [string, string][] = [
    ["blessed-a", "class-blessed"],
    ["peer-b", "peer-shared"],
    ["blessed-c", "class-blessed"],
  ];

  it("drops peer-shared by default", () => {
    expect(filterByTier(rows, false)).toEqual([
      ["blessed-a", "class-blessed"],
      ["blessed-c", "class-blessed"],
    ]);
  });

  it("keeps everything, in order, when includePeerShared is true", () => {
    expect(filterByTier(rows, true)).toEqual(rows);
  });

  it("empty input yields empty output either way", () => {
    expect(filterByTier([], false)).toEqual([]);
    expect(filterByTier([], true)).toEqual([]);
  });
});
