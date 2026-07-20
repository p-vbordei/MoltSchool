// Neon DB client + row mappers.
//
// `getSql` wraps the Neon serverless driver's tagged-template query function —
// no connection pool (Workers are stateless per-request; the HTTP-based Neon
// driver is designed for exactly this). Row mappers translate the snake_case
// columns from `backend/src/kindred/models/*.py` into the camelCase shapes
// used across this codebase (e.g. `librarian.ts`'s `ArtifactRow`).
//
// BYTEA/TIMESTAMPTZ: we can't verify the Neon driver's exact runtime return
// type without a live DB (see TEST_DATABASE_URL-gated test below), so `bytea`
// and `ts` normalize defensively from either plausible form.

import { neon } from "@neondatabase/serverless";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ValidationError } from "./errors.js";

export function getSql(env: { DATABASE_URL: string }) {
  return neon(env.DATABASE_URL);
}

/** Normalize a BYTEA value to Uint8Array. Accepts Uint8Array/Buffer, or a
 * Postgres hex-escape string like "\x0304ab". */
export function bytea(v: unknown): Uint8Array {
  if (v instanceof Uint8Array) return v;
  if (typeof v === "string") {
    const hex = v.startsWith("\\x") ? v.slice(2) : v;
    const out = new Uint8Array(hex.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }
  throw new ValidationError(`bytea: unsupported value type ${typeof v}`);
}

/** Postgres bytea input accepts a `\x`-prefixed hex string regardless of the
 * server's bytea_output setting (verified against the live Neon DB) — used
 * instead of relying on the neon driver's own Buffer-instance detection,
 * which we can't verify without reading its bundled internals. Symmetric
 * with `bytea()` above, which unpacks this same format on the read side.
 * Shared by every route that writes a bytea column (users/agents pubkeys and
 * sigs today; artifacts' author_pubkey/author_sig, invite/membership sigs
 * later). */
export function byteaHex(b: Uint8Array): string {
  return "\\x" + bytesToHex(b);
}

/** Normalize a TIMESTAMPTZ value to an ISO-8601 string. Accepts a JS Date or
 * an ISO/parseable date string. */
export function ts(v: unknown): string {
  if (v instanceof Date) return v.toISOString();
  if (typeof v === "string") return new Date(v).toISOString();
  throw new Error(`ts: unsupported value type ${typeof v}`);
}

/** Parse a JSON column defensively: pass through if already parsed, JSON.parse if a string sneaks in.
 * Exported — health.ts/outcomes.ts/rollback.ts all read JSON `payload` columns off audit_log/events. */
export function jsonColumn<T>(v: unknown): T {
  return typeof v === "string" ? (JSON.parse(v) as T) : (v as T);
}

export interface UserRow {
  id: string;
  email: string;
  displayName: string;
  pubkey: Uint8Array;
}

export function rowToUser(r: any): UserRow {
  return {
    id: r.id,
    email: r.email,
    displayName: r.display_name,
    pubkey: bytea(r.pubkey),
  };
}

export interface AgentRow {
  id: string;
  ownerId: string;
  pubkey: Uint8Array;
  displayName: string;
  attestationSig: Uint8Array;
  attestationScope: string;
  attestationExpiresAt: string;
}

export function rowToAgent(r: any): AgentRow {
  return {
    id: r.id,
    ownerId: r.owner_id,
    pubkey: bytea(r.pubkey),
    displayName: r.display_name,
    attestationSig: bytea(r.attestation_sig),
    // attestation_scope is a JSON-encoded TEXT column — kept as the raw
    // string; the policy layer parses it later.
    attestationScope: r.attestation_scope,
    attestationExpiresAt: ts(r.attestation_expires_at),
  };
}

export interface KindredRow {
  id: string;
  slug: string;
  displayName: string;
  description: string;
  createdBy: string;
  blessThreshold: number;
  isPublic: boolean;
}

export function rowToKindred(r: any): KindredRow {
  return {
    id: r.id,
    slug: r.slug,
    displayName: r.display_name,
    description: r.description,
    createdBy: r.created_by,
    blessThreshold: r.bless_threshold,
    isPublic: r.is_public,
  };
}

export interface InviteRow {
  id: string;
  kindredId: string;
  issuedBy: string;
  token: string;
  expiresAt: string;
  maxUses: number;
  uses: number;
  revoked: boolean;
  issuerSig: Uint8Array;
}

export function rowToInvite(r: any): InviteRow {
  return {
    id: r.id,
    kindredId: r.kindred_id,
    issuedBy: r.issued_by,
    token: r.token,
    expiresAt: ts(r.expires_at),
    maxUses: r.max_uses,
    uses: r.uses,
    revoked: r.revoked,
    issuerSig: bytea(r.issuer_sig),
  };
}

export interface ArtifactRow {
  id: string;
  contentId: string;
  kindredId: string;
  type: string;
  logicalName: string;
  authorPubkey: Uint8Array;
  authorSig: Uint8Array;
  validFrom: string;
  validUntil: string;
  tags: string[];
  outcomeUses: number;
  outcomeSuccesses: number;
  supersededBy: string | null;
  embedding: number[] | null;
  // content_id of the raw body in artifact_bodies (== computeContentId(body)) —
  // nullable for rows that predate this column. Lets /ask retrieval re-fetch
  // body text for lexical scoring. Mirrors Artifact.body_content_id.
  bodyContentId: string | null;
}

export function rowToArtifact(r: any): ArtifactRow {
  return {
    id: r.id,
    contentId: r.content_id,
    kindredId: r.kindred_id,
    type: r.type,
    logicalName: r.logical_name,
    authorPubkey: bytea(r.author_pubkey),
    authorSig: bytea(r.author_sig),
    validFrom: ts(r.valid_from),
    validUntil: ts(r.valid_until),
    tags: jsonColumn<string[]>(r.tags),
    outcomeUses: r.outcome_uses,
    outcomeSuccesses: r.outcome_successes,
    bodyContentId: r.body_content_id ?? null,
    supersededBy: r.superseded_by ?? null,
    embedding: r.embedding == null ? null : jsonColumn<number[]>(r.embedding),
  };
}

// Read-side row types for audit_log/events — outcomes.ts/health.ts/rollback.ts
// read these tables directly (no write helper needed for audit_log beyond
// audit.ts::appendAudit; events writes go through audit.ts::appendEvent).

export interface AuditLogRow {
  id: string;
  kindredId: string;
  agentPubkey: Uint8Array;
  action: string;
  payload: Record<string, any>;
  seq: number;
  createdAt: string;
}

export function rowToAuditLog(r: any): AuditLogRow {
  return {
    id: r.id,
    kindredId: r.kindred_id,
    agentPubkey: bytea(r.agent_pubkey),
    action: r.action,
    payload: jsonColumn<Record<string, any>>(r.payload),
    seq: r.seq,
    createdAt: ts(r.created_at),
  };
}

export interface EventRow {
  id: string;
  kindredId: string;
  seq: number;
  eventType: string;
  payload: Record<string, any>;
  createdAt: string;
}

export function rowToEvent(r: any): EventRow {
  return {
    id: r.id,
    kindredId: r.kindred_id,
    seq: r.seq,
    eventType: r.event_type,
    payload: jsonColumn<Record<string, any>>(r.payload),
    createdAt: ts(r.created_at),
  };
}
