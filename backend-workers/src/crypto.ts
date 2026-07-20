import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import * as ed from "@noble/ed25519";
import { ValidationError } from "./errors.js";

export { bytesToHex, hexToBytes };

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
    throw new ValidationError("canonicalize: NaN/Infinity are not representable");
  }
  if (
    typeof obj === "number" &&
    Number.isInteger(obj) &&
    Math.abs(obj) > 2 ** 53
  ) {
    throw new ValidationError("canonicalize: integer magnitude exceeds 2^53");
  }
  if (typeof obj === "string" && LONE_SURROGATE_RE.test(obj)) {
    throw new ValidationError("canonicalize: string contains a lone surrogate");
  }
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalize).join(",") + "]";
  const keys = Object.keys(obj as Record<string, unknown>).sort(codePointCompare);
  return "{" + keys.map((k) => {
    if (LONE_SURROGATE_RE.test(k)) {
      throw new ValidationError("canonicalize: string contains a lone surrogate");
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
    throw new ValidationError("computeContentId: non-integer numbers are not allowed");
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
  if (!s.startsWith("ed25519:")) throw new ValidationError(`unsupported key format: ${s.slice(0, 10)}`);
  // hexToBytes (from @noble/hashes) throws a bare TypeError/RangeError on bad
  // hex — the ValueError-equivalent for a decode failure — so rethrow as
  // ValidationError to keep it a 400, not a 500, under the shared onError
  // handler (see src/index.ts).
  try {
    return hexToBytes(s.slice("ed25519:".length));
  } catch (e) {
    throw new ValidationError(e instanceof Error ? e.message : String(e));
  }
}

/** Mirrors Python's `secrets.token_urlsafe(nbytes)`: nbytes of CSPRNG output,
 * base64url-encoded, padding stripped. Used for server-minted invite tokens
 * (services/kindreds.py::mint_public_install_invite, services/invites.py via
 * the router's `secrets.token_urlsafe(32)` call) — only the shape (a random
 * URL-safe string) is ever observed over HTTP, never the exact bytes, so no
 * cross-backend byte-identity is required here. */
export function tokenUrlsafe(nbytes: number): string {
  const bytes = new Uint8Array(nbytes);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Decode standard base64, mirroring Python's `base64.b64decode` — a
 * malformed value raises `binascii.Error` there (a ValueError subclass),
 * mapped to 400 by FastAPI's bare-ValueError handler; `atob`'s DOMException
 * is rethrown as ValidationError for the same 400 under the shared onError
 * handler. Used for `inv_body_b64`/`accept_body_b64` (services/invites.py,
 * services/memberships.py) — both verify a signature over these exact
 * decoded bytes with no re-serialization, so plain base64 decode suffices. */
export function base64Decode(s: string): Uint8Array {
  let bin: string;
  try {
    bin = atob(s);
  } catch (e) {
    throw new ValidationError(e instanceof Error ? e.message : String(e));
  }
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
