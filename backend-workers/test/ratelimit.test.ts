import { describe, it, expect } from "vitest";
import { classify } from "../src/ratelimit";

// Ground-truthed against backend/src/kindred/api/middleware.py::
// RateLimitMiddleware._classify running under CPython 3.12:
//
//   def _classify(path, method):
//       if path.endswith("/ask"):
//           return ("ask", 60)
//       if (method == "POST" and "/artifacts" in path
//               and not path.endswith("/bless") and path.count("/") == 4):
//           return ("contribute", 3600)
//       return None
describe("classify() — mirrors middleware.py::_classify", () => {
  it("ask: any method, path ending in /ask", () => {
    expect(classify("/v1/kindreds/my-kindred/ask", "POST")).toEqual({ action: "ask", windowSeconds: 60 });
    expect(classify("/v1/kindreds/my-kindred/ask", "GET")).toEqual({ action: "ask", windowSeconds: 60 });
  });

  it("contribute: POST to the 4-slash /artifacts path (not bless)", () => {
    expect(classify("/v1/kindreds/my-kindred/artifacts", "POST")).toEqual({
      action: "contribute",
      windowSeconds: 3600,
    });
  });

  it("GET /artifacts (listing) is not rate-limited", () => {
    expect(classify("/v1/kindreds/my-kindred/artifacts", "GET")).toBeNull();
  });

  it("/bless sub-path is excluded even though it contains /artifacts", () => {
    expect(classify("/v1/kindreds/my-kindred/artifacts/sha256:abc/bless", "POST")).toBeNull();
  });

  it("/install is not classified here — handled separately by IP, before classify() runs", () => {
    expect(classify("/v1/kindreds/my-kindred/install", "POST")).toBeNull();
  });

  it("unrelated paths are not rate-limited", () => {
    expect(classify("/v1/users", "POST")).toBeNull();
  });
});
