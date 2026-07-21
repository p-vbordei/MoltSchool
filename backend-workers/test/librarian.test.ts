import { describe, it, expect } from "vitest";
import { cosine, retrieveTopK, retrieveTopKLexical, tokenize } from "../src/librarian";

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

// --- Lexical scorer (Task F1) ----------------------------------------------
// Golden vectors below are ported verbatim from
// backend/tests/unit/test_librarian.py — keep both sides in sync.

describe("tokenize", () => {
  it("golden vector: NFKC + lowercase + \\p{L}\\p{N}_ tokens (café_x, not \\w)", () => {
    // Pins the \p{L}\p{N}_ vs \w trap: plain \w is ASCII-only in JS and would
    // split "café_x" apart (or drop the "é"); this must match Python's
    // re.findall(r"\w+", text) exactly.
    expect(tokenize("How do we structure commits? café_x")).toEqual([
      "how", "do", "we", "structure", "commits", "café_x",
    ]);
  });
});

describe("retrieveTopKLexical", () => {
  const now = "2026-01-02T00:00:00Z";

  it("golden vector: 3-row fixture, scores 7/3/3, content_id tiebreak", () => {
    // Same fixture as test_lexical_scoring_golden_vector_and_tiebreak in
    // backend/tests/unit/test_librarian.py:
    //   artifact-a:     logicalName + body both hit  → 7 (3+3+1)
    //   artifact-b-tie: three distinct body-only hits → 3 (1+1+1)
    //   artifact-c-tie: one logicalName hit            → 3 (3+0+0)
    // b-tie/c-tie tie on score by construction — content_id ascending must
    // put artifact-b-tie before artifact-c-tie.
    const rows = [
      {
        contentId: "sha256:artifact-a",
        validUntil: "2027-01-01T00:00:00Z",
        logicalName: "postgres-bloat",
        tags: ["database", "tuning"],
        bodyText: "VACUUM FULL removes bloat from tables",
      },
      {
        contentId: "sha256:artifact-c-tie",
        validUntil: "2027-01-01T00:00:00Z",
        logicalName: "vacuum-basics",
        tags: ["cleanup"],
        bodyText: "general cleanup guidance for busy teams",
      },
      {
        contentId: "sha256:artifact-b-tie",
        validUntil: "2027-01-01T00:00:00Z",
        logicalName: "pgvector-notes",
        tags: ["database"],
        bodyText: "postgres bloat notes and vacuum tips",
      },
    ];
    const r = retrieveTopKLexical(rows, "postgres bloat vacuum", 10, now, false);
    expect(r.scored.map((s) => [s.row.contentId, s.score])).toEqual([
      ["sha256:artifact-a", 7],
      ["sha256:artifact-b-tie", 3],
      ["sha256:artifact-c-tie", 3],
    ]);
    expect(r.expiredShadow).toBe(0);
    expect(r.scored.every((s) => Number.isInteger(s.score))).toBe(true);
  });

  it("excludes zero-score rows", () => {
    const rows = [
      {
        contentId: "a",
        validUntil: "2027-01-01T00:00:00Z",
        logicalName: "react-hooks",
        tags: ["frontend"],
        bodyText: "useEffect cleanup patterns",
      },
    ];
    const r = retrieveTopKLexical(rows, "postgres bloat vacuum", 10, now, false);
    expect(r.scored).toEqual([]);
  });

  it("shares the tail: expired shadow counted, fresh list re-sliced to k", () => {
    const rows = [
      {
        contentId: "expired-best",
        validUntil: "2025-01-01T00:00:00Z", // expired, best lexical score
        logicalName: "postgres-bloat",
        tags: [],
        bodyText: "postgres bloat vacuum",
      },
      {
        contentId: "fresh-lower",
        validUntil: "2027-01-01T00:00:00Z",
        logicalName: "misc",
        tags: [],
        bodyText: "postgres notes",
      },
    ];
    const r = retrieveTopKLexical(rows, "postgres bloat vacuum", 1, now, false);
    expect(r.expiredShadow).toBe(1);
    expect(r.scored.map((s) => s.row.contentId)).toEqual(["fresh-lower"]);
  });
});
