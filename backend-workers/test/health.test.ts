import { describe, it, expect } from "vitest";
import { percentile, pyRoundToEven } from "../src/routes/health";

// Ground-truthed against backend/src/kindred/services/health.py::_percentile
// running under CPython 3.12 (backend/'s interpreter):
//
//   def _percentile(values, q):
//       if not values: return None
//       ordered = sorted(values)
//       idx = max(0, min(len(ordered) - 1, round(q * (len(ordered) - 1))))
//       return ordered[idx]
//
//   for n in range(1, 11):
//       values = [float(i) for i in range(n)]
//       print(n, _percentile(values, 0.5), _percentile(values, 0.9))
//
// n=6 is the case that actually matters: 0.5*(6-1) = 2.5 and 0.9*(6-1) = 4.5
// both land EXACTLY on a tie. Python's round() breaks ties to even (2.5->2,
// 4.5->4); JS's Math.round breaks ties away from zero (2.5->3, 4.5->5) — a
// naive port using Math.round would silently pick a different sample index
// (and thus a different p50/p90 value) than FastAPI whenever a sample size
// produces an exact .5, which is exactly what pyRoundToEven exists to avoid.
describe("percentile() / pyRoundToEven() — matches Python's round-half-to-even _percentile", () => {
  const cases: Array<[number, number, number]> = [
    [1, 0.0, 0.0],
    [2, 0.0, 1.0],
    [3, 1.0, 2.0],
    [4, 2.0, 3.0],
    [5, 2.0, 4.0],
    [6, 2.0, 4.0], // the tie case: round(2.5)=2, round(4.5)=4 (both round DOWN to even)
    [7, 3.0, 5.0],
    [8, 4.0, 6.0],
    [9, 4.0, 7.0],
    [10, 4.0, 8.0],
  ];

  for (const [n, expectedP50, expectedP90] of cases) {
    it(`n=${n}: p50=${expectedP50}, p90=${expectedP90}`, () => {
      const values = Array.from({ length: n }, (_, i) => i);
      expect(percentile(values, 0.5)).toBe(expectedP50);
      expect(percentile(values, 0.9)).toBe(expectedP90);
    });
  }

  it("empty sample -> null (not 0), matching Python's `if not values: return None`", () => {
    expect(percentile([], 0.5)).toBeNull();
    expect(percentile([], 0.9)).toBeNull();
  });

  it("pyRoundToEven ties break to the nearest EVEN integer (Math.round would not)", () => {
    expect(pyRoundToEven(2.5)).toBe(2);
    expect(pyRoundToEven(4.5)).toBe(4);
    expect(pyRoundToEven(1.5)).toBe(2);
    expect(pyRoundToEven(0.5)).toBe(0);
    expect(pyRoundToEven(3.5)).toBe(4);
  });

  it("pyRoundToEven rounds a non-tie normally", () => {
    expect(pyRoundToEven(2.4)).toBe(2);
    expect(pyRoundToEven(2.6)).toBe(3);
  });
});
