// Copied from backend-workers/src/crypto.ts (the already-working TS mirror of
// backend/src/kindred/crypto/*.py) rather than re-derived, per task instructions —
// the contract tests must sign exactly what the Python backend verifies, byte for
// byte, and this file is the proven-correct implementation of that.
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import * as ed from "@noble/ed25519";

export { bytesToHex, hexToBytes, utf8ToBytes };

// Compare strings by Unicode code point (not UTF-16 code unit), so astral
// characters sort the same as Python's `sort_keys=True` (which sorts by
// code point).
function codePointCompare(a: string, b: string): number {
  const ac = Array.from(a);
  const bc = Array.from(b);
  const len = Math.min(ac.length, bc.length);
  for (let i = 0; i < len; i++) {
    const ap = ac[i].codePointAt(0)!;
    const bp = bc[i].codePointAt(0)!;
    if (ap !== bp) return ap - bp;
  }
  return ac.length - bc.length;
}

const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// Deterministic JSON: sorted keys recursively, no whitespace, UTF-8, no ascii escape.
function canonicalize(obj: unknown): string {
  if (typeof obj === "number" && !Number.isFinite(obj)) {
    throw new Error("canonicalize: NaN/Infinity are not representable");
  }
  if (
    typeof obj === "number" &&
    Number.isInteger(obj) &&
    Math.abs(obj) > 2 ** 53
  ) {
    throw new Error("canonicalize: integer magnitude exceeds 2^53");
  }
  if (typeof obj === "string" && LONE_SURROGATE_RE.test(obj)) {
    throw new Error("canonicalize: string contains a lone surrogate");
  }
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalize).join(",") + "]";
  const keys = Object.keys(obj as Record<string, unknown>).sort(codePointCompare);
  return "{" + keys.map((k) => {
    if (LONE_SURROGATE_RE.test(k)) {
      throw new Error("canonicalize: string contains a lone surrogate");
    }
    return JSON.stringify(k) + ":" + canonicalize((obj as Record<string, unknown>)[k]);
  }).join(",") + "}";
}

export function canonicalJson(obj: unknown): Uint8Array {
  return utf8ToBytes(canonicalize(obj));
}

// Recursively reject any non-integer number (bools/ints/strings/arrays/nested
// objects pass through). Used only by computeContentId — the cross-backend
// critical path — so payloads are integer-only and cannot diverge on float
// formatting between JS and Python.
function assertIntegerOnly(v: unknown): void {
  if (typeof v === "number" && !Number.isInteger(v)) {
    throw new Error("computeContentId: non-integer numbers are not allowed");
  }
  if (Array.isArray(v)) {
    for (const item of v) assertIntegerOnly(item);
  } else if (v !== null && typeof v === "object") {
    for (const val of Object.values(v as Record<string, unknown>)) assertIntegerOnly(val);
  }
}

export function computeContentId(payload: unknown | Uint8Array): string {
  if (!(payload instanceof Uint8Array)) assertIntegerOnly(payload);
  const bytes = payload instanceof Uint8Array ? payload : canonicalJson(payload);
  return "sha256:" + bytesToHex(sha256(bytes));
}

export async function sign(skHex: string, msg: Uint8Array): Promise<Uint8Array> {
  return ed.signAsync(msg, hexToBytes(skHex));
}

export async function verify(pk: Uint8Array, msg: Uint8Array, sig: Uint8Array): Promise<boolean> {
  try { return await ed.verifyAsync(sig, msg, pk); } catch { return false; }
}

export function pubkeyToStr(pk: Uint8Array): string { return "ed25519:" + bytesToHex(pk); }

export function strToPubkey(s: string): Uint8Array {
  if (!s.startsWith("ed25519:")) throw new Error(`unsupported key format: ${s.slice(0, 10)}`);
  return hexToBytes(s.slice("ed25519:".length));
}

// --- Added for contract-tests (not present in backend-workers' copy): mint fresh
// ed25519 keypairs for fixtures. ---
export interface Keypair {
  sk: Uint8Array;
  skHex: string;
  pk: Uint8Array;
  pubkeyStr: string;
}

export async function generateKeypair(): Promise<Keypair> {
  const sk = ed.utils.randomSecretKey();
  const pk = await ed.getPublicKeyAsync(sk);
  return { sk, skHex: bytesToHex(sk), pk, pubkeyStr: pubkeyToStr(pk) };
}
