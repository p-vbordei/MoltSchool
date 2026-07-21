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
//
// task-SEC2 fix: error messages below now spell the PYTHON function name
// ("canonical_json:") rather than this file's own name ("canonicalize:") —
// backend/src/kindred/crypto/canonical.py's `canonical_json` is what a
// caller actually invoked (canonicalJson(), just below), so its message is
// what both backends must render identically. Was "canonicalize:" — the
// contract only asserted `{error, message: expect.any(String)}` for these
// paths, so the divergence went unnoticed until compared byte-for-byte.
function canonicalize(obj: unknown): string {
  if (typeof obj === "number" && !Number.isFinite(obj)) {
    throw new ValidationError("canonical_json: NaN/Infinity are not representable");
  }
  if (
    typeof obj === "number" &&
    Number.isInteger(obj) &&
    Math.abs(obj) > 2 ** 53
  ) {
    throw new ValidationError("canonical_json: integer magnitude exceeds 2^53");
  }
  if (typeof obj === "string" && LONE_SURROGATE_RE.test(obj)) {
    throw new ValidationError("canonical_json: string contains a lone surrogate");
  }
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalize).join(",") + "]";
  const keys = Object.keys(obj as Record<string, unknown>).sort(codePointCompare);
  return "{" + keys.map((k) => {
    if (LONE_SURROGATE_RE.test(k)) {
      throw new ValidationError("canonical_json: string contains a lone surrogate");
    }
    return JSON.stringify(k) + ":" + canonicalize((obj as Record<string, unknown>)[k]);
  }).join(",") + "}";
}

export function canonicalJson(obj: unknown): Uint8Array {
  return utf8ToBytes(canonicalize(obj));
}

// task-SEC2 fix: `canonicalize()`'s own `Math.abs(obj) > 2**53` guard above
// can never see a huge integer coming from an HTTP request body — the
// standard `JSON.parse` that `c.req.json()` uses under the hood already
// rounds any integer literal past 2^53 to the nearest representable double
// BEFORE our code ever runs (e.g. the wire literal `9007199254740993`
// silently becomes `9007199254740992`, which then passes the `> 2**53`
// check with room to spare). Python's `json.loads` has arbitrary-precision
// ints and loses nothing, so `canonical_json`'s own guard genuinely fires
// there for the exact literal the client sent — the two backends can only
// agree if the TS side inspects the RAW REQUEST TEXT for an oversized
// integer literal before handing it to `JSON.parse` at all.
//
// Scoped to the two call sites that run arbitrary CLIENT-supplied JSON
// through canonicalJson/computeContentId (artifacts.ts's `metadata`,
// users.ts's `scope`) rather than applied to every request body: other
// fields elsewhere (e.g. rollback's `up_to_seq`) are plain ints Python never
// runs through canonical_json, so a blanket guard would reject requests
// FastAPI happily accepts — the opposite of the goal here.
//
// Masks out quoted string contents (so a huge digit string like a hex
// pubkey never false-positives) then scans what's left for bare integer
// literals — BigInt comparison keeps this exact, unlike parsing the token
// back into a `number`, which would just reintroduce the same precision
// loss this function exists to catch.
const JSON_STRING_TOKEN_RE = /"(?:[^"\\]|\\.)*"/g;
const JSON_NUMBER_TOKEN_RE = /-?\d+(\.\d+)?([eE][+-]?\d+)?/g;
const MAX_SAFE_MAGNITUDE = 9007199254740992n; // 2**53, matches canonical.py's _MAX_SAFE_INT

export function rejectHugeIntLiterals(rawBody: string): void {
  const masked = rawBody.replace(JSON_STRING_TOKEN_RE, (m) => `"${"_".repeat(m.length - 2)}"`);
  JSON_NUMBER_TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = JSON_NUMBER_TOKEN_RE.exec(masked))) {
    if (m[1] || m[2]) continue; // has a decimal point or exponent -> not a bare integer literal
    const token = m[0];
    const digits = token.startsWith("-") ? token.slice(1) : token;
    if (BigInt(digits) > MAX_SAFE_MAGNITUDE) {
      throw new ValidationError("canonical_json: integer magnitude exceeds 2^53");
    }
  }
}

// Recursively reject any non-integer number (bools/ints/strings/arrays/nested
// objects pass through). Used only by computeContentId — the cross-backend
// critical path — so payloads are integer-only and cannot diverge on float
// formatting between JS and Python.
//
// task-SEC2 fix: message now spells the Python name ("compute_content_id:"),
// matching content_id.py::compute_content_id's own message — was
// "computeContentId:" (this file's name), a byte-for-byte mismatch the
// contract only caught once asserted exactly rather than shape-only.
function assertIntegerOnly(v: unknown): void {
  if (typeof v === "number" && !Number.isInteger(v)) {
    throw new ValidationError("compute_content_id: non-integer numbers are not allowed");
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
