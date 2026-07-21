import { describe, it, expect } from "vitest";
import { neon } from "@neondatabase/serverless";
import { bytea, ts, rowToUser, rowToAgent, rowToKindred, rowToArtifact } from "../src/db";

// --- gated connectivity test: skips unless TEST_DATABASE_URL is set ---
const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)("neon connectivity", () => {
  it("selects 1", async () => {
    const sql = neon(url!);
    const rows = await sql`select 1 as n`;
    expect(rows[0].n).toBe(1);
  });
});

// --- bytea() helper ---
describe("bytea()", () => {
  const bytes = new Uint8Array([0x03, 0x04, 0xab]);

  it("accepts a Uint8Array/Buffer and returns it as Uint8Array", () => {
    const out = bytea(bytes);
    expect(out).toBeInstanceOf(Uint8Array);
    expect(Array.from(out)).toEqual([0x03, 0x04, 0xab]);
  });

  it("accepts a Postgres hex string (\\x-prefixed) and hex-decodes it", () => {
    const out = bytea("\\x0304ab");
    expect(out).toBeInstanceOf(Uint8Array);
    expect(Array.from(out)).toEqual([0x03, 0x04, 0xab]);
  });

  it("both input forms produce identical bytes", () => {
    expect(Array.from(bytea(bytes))).toEqual(Array.from(bytea("\\x0304ab")));
  });

  it("handles empty bytea", () => {
    expect(Array.from(bytea("\\x"))).toEqual([]);
    expect(Array.from(bytea(new Uint8Array()))).toEqual([]);
  });
});

// --- ts() helper ---
describe("ts()", () => {
  it("accepts a Date and returns its ISO string", () => {
    const d = new Date("2026-01-02T03:04:05.000Z");
    expect(ts(d)).toBe("2026-01-02T03:04:05.000Z");
  });

  it("accepts an ISO string and normalizes it", () => {
    expect(ts("2026-01-02T03:04:05.000Z")).toBe("2026-01-02T03:04:05.000Z");
  });

  it("normalizes a non-Z-suffixed timestamp string to ISO-8601", () => {
    expect(ts("2026-01-02T03:04:05+00:00")).toBe("2026-01-02T03:04:05.000Z");
  });
});

// --- row mappers ---
describe("rowToUser", () => {
  it("maps snake_case columns to camelCase shape", () => {
    const row = {
      id: "11111111-1111-1111-1111-111111111111",
      email: "a@b.com",
      display_name: "Alice",
      pubkey: new Uint8Array([1, 2, 3]),
    };
    expect(rowToUser(row)).toEqual({
      id: "11111111-1111-1111-1111-111111111111",
      email: "a@b.com",
      displayName: "Alice",
      pubkey: new Uint8Array([1, 2, 3]),
    });
  });

  it("hex-string pubkey normalizes the same as Uint8Array", () => {
    const row = {
      id: "1",
      email: "a@b.com",
      display_name: "Alice",
      pubkey: "\\x010203",
    };
    expect(rowToUser(row).pubkey).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("rowToAgent", () => {
  it("maps snake_case columns, keeps attestation_scope as raw string, normalizes ts", () => {
    const row = {
      id: "agent-1",
      owner_id: "user-1",
      pubkey: new Uint8Array([9, 9]),
      display_name: "Bot",
      attestation_sig: new Uint8Array([7, 7]),
      attestation_scope: '{"kindreds":["k1"]}',
      attestation_expires_at: new Date("2026-06-01T00:00:00Z"),
    };
    expect(rowToAgent(row)).toEqual({
      id: "agent-1",
      ownerId: "user-1",
      pubkey: new Uint8Array([9, 9]),
      displayName: "Bot",
      attestationSig: new Uint8Array([7, 7]),
      attestationScope: '{"kindreds":["k1"]}',
      attestationExpiresAt: "2026-06-01T00:00:00.000Z",
    });
  });

  it("accepts ISO string form for attestation_expires_at", () => {
    const row = {
      id: "agent-1",
      owner_id: "user-1",
      pubkey: new Uint8Array([9, 9]),
      display_name: "Bot",
      attestation_sig: new Uint8Array([7, 7]),
      attestation_scope: "{}",
      attestation_expires_at: "2026-06-01T00:00:00Z",
    };
    expect(rowToAgent(row).attestationExpiresAt).toBe("2026-06-01T00:00:00.000Z");
  });
});

describe("rowToKindred", () => {
  it("maps snake_case columns to camelCase shape", () => {
    const row = {
      id: "k1",
      slug: "my-kindred",
      display_name: "My Kindred",
      description: "desc",
      created_by: "user-1",
      bless_threshold: 2,
      is_public: true,
    };
    expect(rowToKindred(row)).toEqual({
      id: "k1",
      slug: "my-kindred",
      displayName: "My Kindred",
      description: "desc",
      createdBy: "user-1",
      blessThreshold: 2,
      isPublic: true,
    });
  });
});

describe("rowToArtifact", () => {
  const base = {
    id: "art-1",
    content_id: "sha256:abc",
    kindred_id: "k1",
    type: "principle",
    logical_name: "some-name",
    author_pubkey: new Uint8Array([1]),
    author_sig: new Uint8Array([2]),
    valid_from: new Date("2026-01-01T00:00:00Z"),
    valid_until: new Date("2026-12-31T00:00:00Z"),
    tags: ["a", "b"],
    outcome_uses: 5,
    outcome_successes: 3,
    superseded_by: null,
    embedding: null,
    body_content_id: null,
  };

  it("maps snake_case columns with embedding:null", () => {
    expect(rowToArtifact(base)).toEqual({
      id: "art-1",
      contentId: "sha256:abc",
      kindredId: "k1",
      type: "principle",
      logicalName: "some-name",
      authorPubkey: new Uint8Array([1]),
      authorSig: new Uint8Array([2]),
      validFrom: "2026-01-01T00:00:00.000Z",
      validUntil: "2026-12-31T00:00:00.000Z",
      tags: ["a", "b"],
      outcomeUses: 5,
      outcomeSuccesses: 3,
      supersededBy: null,
      embedding: null,
      bodyContentId: null,
    });
  });

  it("maps body_content_id when present", () => {
    const row = { ...base, body_content_id: "sha256:def" };
    expect(rowToArtifact(row).bodyContentId).toBe("sha256:def");
  });

  it("maps embedding as number[] when present", () => {
    const row = { ...base, embedding: [0.1, 0.2, 0.3] };
    expect(rowToArtifact(row).embedding).toEqual([0.1, 0.2, 0.3]);
  });

  it("defensively JSON.parses tags/embedding if the driver returns a JSON string", () => {
    const row = { ...base, tags: '["x","y"]', embedding: "[0.5,0.6]" };
    const mapped = rowToArtifact(row);
    expect(mapped.tags).toEqual(["x", "y"]);
    expect(mapped.embedding).toEqual([0.5, 0.6]);
  });

  it("carries a non-null superseded_by through", () => {
    const row = { ...base, superseded_by: "art-0" };
    expect(rowToArtifact(row).supersededBy).toBe("art-0");
  });
});
