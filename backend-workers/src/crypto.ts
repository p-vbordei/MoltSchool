import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes, utf8ToBytes } from "@noble/hashes/utils.js";
import * as ed from "@noble/ed25519";

export { bytesToHex, hexToBytes };

// Deterministic JSON: sorted keys recursively, no whitespace, UTF-8, no ascii escape.
function canonicalize(obj: unknown): string {
  if (obj === null || typeof obj !== "object") return JSON.stringify(obj);
  if (Array.isArray(obj)) return "[" + obj.map(canonicalize).join(",") + "]";
  const keys = Object.keys(obj as Record<string, unknown>).sort();
  return "{" + keys.map((k) =>
    JSON.stringify(k) + ":" + canonicalize((obj as Record<string, unknown>)[k])
  ).join(",") + "}";
}

export function canonicalJson(obj: unknown): Uint8Array {
  return utf8ToBytes(canonicalize(obj));
}

export function computeContentId(payload: unknown | Uint8Array): string {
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
