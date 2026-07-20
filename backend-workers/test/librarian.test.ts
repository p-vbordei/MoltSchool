import { describe, it, expect } from "vitest";
import { cosine, retrieveTopK } from "../src/librarian";

describe("cosine", () => {
  it("identical vectors → ~1", () => expect(cosine([1, 0], [1, 0])).toBeCloseTo(1));
  it("orthogonal → ~0", () => expect(cosine([1, 0], [0, 1])).toBeCloseTo(0));
  it("length mismatch → 0", () => expect(cosine([1], [1, 0])).toBe(0));
  it("zero vector → 0", () => expect(cosine([0, 0], [1, 1])).toBe(0));
  it("empty vector → 0", () => expect(cosine([], [])).toBe(0));
});

describe("retrieveTopK", () => {
  const now = "2026-01-02T00:00:00Z";

  it("skips rows with null embedding", () => {
    const rows = [
      { contentId: "a", embedding: null, validUntil: "2027-01-01T00:00:00Z" },
      { contentId: "b", embedding: [1, 0], validUntil: "2027-01-01T00:00:00Z" },
    ];
    const r = retrieveTopK(rows, [1, 0], 5, now, false);
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["b"]);
  });

  it("sorts by score descending", () => {
    const rows = [
      { contentId: "low", embedding: [0, 1], validUntil: "2027-01-01T00:00:00Z" },
      { contentId: "high", embedding: [1, 0], validUntil: "2027-01-01T00:00:00Z" },
      { contentId: "mid", embedding: [1, 1], validUntil: "2027-01-01T00:00:00Z" },
    ];
    const r = retrieveTopK(rows, [1, 0], 3, now, false);
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["high", "mid", "low"]);
  });

  it("the subtle shadow scenario: expired top hit becomes shadow, fresh list excludes it", () => {
    const rows = [
      { contentId: "a", embedding: [1, 0], validUntil: "2025-01-01T00:00:00Z" }, // expired, best score
      { contentId: "b", embedding: [0.9, 0.1], validUntil: "2027-01-01T00:00:00Z" }, // fresh
    ];
    const r = retrieveTopK(rows, [1, 0], 1, now, false);
    expect(r.expiredShadow).toBe(1);
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["b"]);
  });

  it("validUntil exactly equal to now counts as expired (<=)", () => {
    const rows = [
      { contentId: "a", embedding: [1, 0], validUntil: now },
    ];
    const r = retrieveTopK(rows, [1, 0], 1, now, false);
    expect(r.expiredShadow).toBe(1);
    expect(r.scored).toEqual([]);
  });

  it("mixed case: 3 rows, 2 fresh 1 expired, k=2 — shadow count and fresh set/order", () => {
    const rows = [
      { contentId: "expired-best", embedding: [1, 0], validUntil: "2025-01-01T00:00:00Z" }, // score 1.0, expired
      { contentId: "fresh-mid", embedding: [0.9, 0.1], validUntil: "2027-01-01T00:00:00Z" }, // fresh
      { contentId: "fresh-low", embedding: [0, 1], validUntil: "2027-01-01T00:00:00Z" }, // fresh, orthogonal
    ];
    const r = retrieveTopK(rows, [1, 0], 2, now, false);
    // pre-filter top-2 (by score desc) = [expired-best, fresh-mid] → 1 expired in that slice
    expect(r.expiredShadow).toBe(1);
    // fresh list re-sliced to k=2, independent of the pre-filter top-k
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["fresh-mid", "fresh-low"]);
  });

  it("includeExpired=true returns full top-k including expired rows, shadow=0", () => {
    const rows = [
      { contentId: "a", embedding: [1, 0], validUntil: "2025-01-01T00:00:00Z" },
      { contentId: "b", embedding: [0.9, 0.1], validUntil: "2027-01-01T00:00:00Z" },
    ];
    const r = retrieveTopK(rows, [1, 0], 1, now, true);
    expect(r.expiredShadow).toBe(0);
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["a"]);
  });

  it("carries arbitrary extra fields through untouched", () => {
    const rows = [
      { contentId: "a", embedding: [1, 0], validUntil: "2027-01-01T00:00:00Z", tier: "class-blessed", content: "x" },
    ];
    const r = retrieveTopK(rows, [1, 0], 1, now, false);
    expect(r.scored[0].row).toEqual(rows[0]);
  });
});
