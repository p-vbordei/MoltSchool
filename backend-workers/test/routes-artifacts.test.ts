import { describe, it, expect } from "vitest";
import { validateTypeSpecific } from "../src/routes/artifacts";
import { ValidationError } from "../src/errors";

// Mirrors backend/src/kindred/services/artifacts.py::_validate_type_specific
// and its ground-truth cases in
// backend/tests/unit/test_services_artifacts_v1_types.py — same inputs, same
// pass/fail outcomes, byte-identical error messages.
const enc = (s: string) => new TextEncoder().encode(s);
const jsonBody = (obj: unknown) => enc(JSON.stringify(obj));

describe("validateTypeSpecific — repo_ref", () => {
  const base = {
    repo_url: "https://github.com/kindred/backend",
    commit_sha: "a".repeat(40),
    summary: "Kindred backend — KAF signing + artifact service.",
  };

  it("accepts a well-formed repo_ref body", () => {
    expect(() => validateTypeSpecific({ type: "repo_ref" }, jsonBody(base))).not.toThrow();
  });

  it("rejects a non-https repo_url", () => {
    const body = jsonBody({ ...base, repo_url: "http://github.com/x/y" });
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(ValidationError);
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(
      "repo_ref: repo_url must be an https:// URL",
    );
  });

  it("rejects a malformed commit_sha (ground-truthed exact message)", () => {
    const body = jsonBody({ ...base, commit_sha: "ZZZ" });
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(
      "repo_ref: commit_sha must be a 40-char lowercase hex string",
    );
  });

  it("rejects an uppercase commit_sha (must be lowercase)", () => {
    const body = jsonBody({ ...base, commit_sha: "A".repeat(40) });
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow("commit_sha");
  });

  it("rejects a missing summary key with a 'missing required body keys' message", () => {
    const { summary, ...rest } = base;
    const body = jsonBody(rest);
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(
      "repo_ref: missing required body keys: summary",
    );
  });

  it("rejects a blank (whitespace-only) summary", () => {
    const body = jsonBody({ ...base, summary: "   " });
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(
      "repo_ref: summary must be a non-empty string",
    );
  });

  it("rejects a summary over 4096 chars", () => {
    const body = jsonBody({ ...base, summary: "x".repeat(4097) });
    expect(() => validateTypeSpecific({ type: "repo_ref" }, body)).toThrow(
      "repo_ref: summary exceeds 4096 chars (got 4097)",
    );
  });
});

describe("validateTypeSpecific — conversation_distilled", () => {
  it("accepts a UUID source_audit_id + non-empty body", () => {
    const metadata = { type: "conversation_distilled", source_audit_id: "11111111-1111-1111-1111-111111111111" };
    expect(() => validateTypeSpecific(metadata, enc("some transcript"))).not.toThrow();
  });

  it("rejects a missing source_audit_id", () => {
    expect(() => validateTypeSpecific({ type: "conversation_distilled" }, enc("body"))).toThrow(
      "conversation_distilled: metadata.source_audit_id must be a UUID string",
    );
  });

  it("rejects a non-UUID source_audit_id", () => {
    const metadata = { type: "conversation_distilled", source_audit_id: "not-a-uuid" };
    expect(() => validateTypeSpecific(metadata, enc("body"))).toThrow("source_audit_id");
  });

  it("rejects an empty body", () => {
    const metadata = { type: "conversation_distilled", source_audit_id: "11111111-1111-1111-1111-111111111111" };
    expect(() => validateTypeSpecific(metadata, new Uint8Array())).toThrow(
      "conversation_distilled: body must not be empty",
    );
  });
});

describe("validateTypeSpecific — benchmark_ref", () => {
  const base = {
    harness_url: "https://github.com/kindred/bench/tree/main/harnesses/injection",
    script_sha256: "sha256:" + "d".repeat(64),
    last_pass_ts: "2026-04-18T00:00:00+00:00",
    runtime_seconds: 42,
  };

  it("accepts a well-formed benchmark_ref body", () => {
    expect(() => validateTypeSpecific({ type: "benchmark_ref" }, jsonBody(base))).not.toThrow();
  });

  it("rejects a malformed script_sha256 (wrong algo prefix)", () => {
    const body = jsonBody({ ...base, script_sha256: "sha1:deadbeef" });
    expect(() => validateTypeSpecific({ type: "benchmark_ref" }, body)).toThrow(
      "benchmark_ref: script_sha256 must match 'sha256:<64-hex>'",
    );
  });

  it("rejects runtime_seconds <= 0", () => {
    const body = jsonBody({ ...base, runtime_seconds: 0 });
    expect(() => validateTypeSpecific({ type: "benchmark_ref" }, body)).toThrow(
      "benchmark_ref: runtime_seconds must be a positive integer",
    );
  });

  it("rejects a boolean runtime_seconds (Python's isinstance(x, bool) special-case)", () => {
    const body = jsonBody({ ...base, runtime_seconds: true });
    expect(() => validateTypeSpecific({ type: "benchmark_ref" }, body)).toThrow(
      "benchmark_ref: runtime_seconds must be a positive integer",
    );
  });

  it("rejects a non-integer runtime_seconds", () => {
    const body = jsonBody({ ...base, runtime_seconds: 1.5 });
    expect(() => validateTypeSpecific({ type: "benchmark_ref" }, body)).toThrow(
      "benchmark_ref: runtime_seconds must be a positive integer",
    );
  });
});

describe("validateTypeSpecific — other types (claude_md, routine, skill_ref)", () => {
  it("has no type-specific rules — anything passes untouched", () => {
    expect(() => validateTypeSpecific({ type: "routine" }, enc("anything"))).not.toThrow();
    expect(() => validateTypeSpecific({ type: "claude_md" }, new Uint8Array())).not.toThrow();
  });
});
