import { describe, it, expect } from "vitest";
import { pythonIsoformat } from "../src/routes/users";

// pythonIsoformat mirrors Python's `datetime.fromisoformat(x).isoformat()`
// round-trip — the CRITICAL gotcha from task-7-brief.md: register_agent
// re-serializes expires_at this way BEFORE verifying the owner's signature,
// so a mismatch here breaks cross-backend signature verification silently
// (both backends compute *a* signature preimage, just not the same bytes).
// Expected values below were captured directly from CPython 3.12 (backend/'s
// interpreter), not derived from this implementation.
describe("pythonIsoformat (mirrors datetime.fromisoformat(x).isoformat())", () => {
  it("a fixed point of the round-trip (contract-tests' stableIso() form) is unchanged", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19+00:00")).toBe("2026-08-19T18:12:19+00:00");
  });

  it("normalizes Z to +00:00", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19Z")).toBe("2026-08-19T18:12:19+00:00");
  });

  it("keeps non-zero microseconds", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19.500000+00:00")).toBe("2026-08-19T18:12:19.500000+00:00");
  });

  it("drops all-zero microseconds entirely (not .000000)", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19.000000+00:00")).toBe("2026-08-19T18:12:19+00:00");
  });

  it("pads a short fractional part to 6 digits", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19.5Z")).toBe("2026-08-19T18:12:19.500000+00:00");
  });

  it("normalizes a colonless offset to +HH:MM", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19+0200")).toBe("2026-08-19T18:12:19+02:00");
  });

  it("leaves a naive (offset-less) datetime without an offset", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19")).toBe("2026-08-19T18:12:19");
  });

  it("accepts a space separator like Python does, renders T", () => {
    expect(pythonIsoformat("2026-08-19 18:12:19+00:00")).toBe("2026-08-19T18:12:19+00:00");
  });

  it("defaults missing seconds to :00", () => {
    expect(pythonIsoformat("2026-08-19T18:12+00:00")).toBe("2026-08-19T18:12:00+00:00");
  });

  // Ground-truthed against CPython 3.12 (backend/'s interpreter):
  //   uv run python3 -c "from datetime import datetime; \
  //     print(datetime.fromisoformat('2026-08-19T18:12:19.1234567').isoformat())"
  //   -> 2026-08-19T18:12:19.123456
  it("truncates a 7+ digit fractional part to 6 digits (matches CPython's truncation, not a throw)", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19.1234567")).toBe("2026-08-19T18:12:19.123456");
  });

  // Ground-truthed against CPython 3.12:
  //   uv run python3 -c "from datetime import datetime; \
  //     print(datetime.fromisoformat('2026-08-19T18:12:19+02').isoformat())"
  //   -> 2026-08-19T18:12:19+02:00
  it("defaults a bare +HH offset's missing minutes to :00 (matches CPython, not a throw)", () => {
    expect(pythonIsoformat("2026-08-19T18:12:19+02")).toBe("2026-08-19T18:12:19+02:00");
  });

  it("throws (mapped to 400 ValidationError by the shared onError handler) on garbage input", () => {
    expect(() => pythonIsoformat("not-a-date")).toThrow();
  });
});
