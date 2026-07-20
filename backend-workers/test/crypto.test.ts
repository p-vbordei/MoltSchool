import { describe, it, expect } from "vitest";
import { utf8ToBytes, bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import {
  canonicalJson,
  computeContentId,
  sign,
  verify,
  pubkeyToStr,
  strToPubkey,
} from "../src/crypto";

const dec = new TextDecoder();

describe("canonical json", () => {
  it("sorts keys, no whitespace, no ascii escape (numbers)", () => {
    const out = dec.decode(canonicalJson({ b: 1, a: 2, z: [3, 2, 1] }));
    expect(out).toBe('{"a":2,"b":1,"z":[3,2,1]}');
  });

  it("sorts keys recursively, no whitespace, no ascii escape (unicode)", () => {
    const out = dec.decode(canonicalJson({ b: 1, a: "ü", nested: { z: 2, y: 1 } }));
    expect(out).toBe('{"a":"ü","b":1,"nested":{"y":1,"z":2}}');
  });
});

describe("content id", () => {
  it("matches Python sha256 of canonical json", () => {
    expect(computeContentId({ a: 1, b: 2 })).toBe(
      "sha256:43258cff783fe7036d8a43033f830adfc60ec037382473548ac742b888292777"
    );
  });

  it("matches Python for unicode payloads (ensure_ascii=false)", () => {
    expect(computeContentId({ name: "ü" })).toBe(
      "sha256:6e960c8bc773c27b4395e01e392b618bb00fce3eee764361b9fb7d4da6ad4c66"
    );
  });
});

describe("canonicalization hardening (H1)", () => {
  it("canonicalJson rejects NaN (A3)", () => {
    expect(() => canonicalJson({ score: NaN })).toThrow();
  });

  it("canonicalJson rejects Infinity / -Infinity", () => {
    expect(() => canonicalJson({ score: Infinity })).toThrow();
    expect(() => canonicalJson({ score: -Infinity })).toThrow();
  });

  it("canonicalJson rejects integers with magnitude > 2^53 (A4)", () => {
    // 2**53 + 1 (9007199254740993) is not exactly representable as a JS
    // double — it rounds down to 2**53 and would no longer throw. Use
    // 2**53 + 2, which is exactly representable and unambiguously > 2^53.
    expect(() => canonicalJson({ nonce: 2 ** 53 + 2 })).toThrow();
  });

  it("canonicalJson accepts exactly 2^53 (boundary, symmetric with Python)", () => {
    expect(() => canonicalJson({ nonce: 2 ** 53 })).not.toThrow();
    const out = dec.decode(canonicalJson({ nonce: 2 ** 53 }));
    expect(out).toBe('{"nonce":9007199254740992}');
  });

  it("canonicalJson still serializes finite non-integer floats (audit path)", () => {
    const out = dec.decode(canonicalJson({ score: 0.8 }));
    expect(out).toBe('{"score":0.8}');
  });

  it("canonicalJson sorts object keys by Unicode code point (B1)", () => {
    const obj: Record<string, number> = {};
    obj["\u{10000}"] = 2;
    obj["￿"] = 1;
    const out = dec.decode(canonicalJson(obj));
    expect(out).toBe('{"￿":1,"\u{10000}":2}');
  });

  it("canonicalJson rejects a lone (unpaired) high surrogate (B2)", () => {
    expect(() => canonicalJson({ text: "\uD800" })).toThrow();
  });

  it("computeContentId rejects non-integer floats (A1)", () => {
    expect(() => computeContentId({ weight: 1.5 })).toThrow();
  });

  it("computeContentId still accepts integers, bools, strings, arrays, nested payloads", () => {
    expect(() => computeContentId({ a: 1, b: true, c: "x", d: [1, 2], e: { f: 3 } })).not.toThrow();
  });
});

describe("pubkey format", () => {
  it("round-trips ed25519:hex", () => {
    const hex = "00".repeat(32);
    expect(pubkeyToStr(strToPubkey("ed25519:" + hex))).toBe("ed25519:" + hex);
  });

  it("round-trips the golden cross-lang pubkey", () => {
    const s = "ed25519:03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
    expect(pubkeyToStr(strToPubkey(s))).toBe(s);
  });

  it("rejects bad prefix", () => {
    expect(() => strToPubkey("rsa:abc")).toThrow();
  });
});

describe("ed25519 cross-language vector (PyNaCl-generated)", () => {
  const SK = "000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f";
  const PUBKEY_STR = "ed25519:03a107bff3ce10be1d70dd18e74bc09967e4d6309ba50d5f1ddc8664125531b8";
  const MESSAGE = "kindred-cross-lang-vector";
  const SIG =
    "f2ecc7bad2bcb6aafc1cc412cb35018cf2756a14e60e63174db04035739e6e11470bcc19fe9cf8d5bb5e030b0cdb77eefad8fc542e9909f39355669c38c6b003";

  it("signs deterministically to match Python/PyNaCl's output", async () => {
    const sig = await sign(SK, utf8ToBytes(MESSAGE));
    expect(bytesToHex(sig)).toBe(SIG);
  });

  it("verifies a Python-produced signature under the Python-derived pubkey", async () => {
    const pk = strToPubkey(PUBKEY_STR);
    const ok = await verify(pk, utf8ToBytes(MESSAGE), hexToBytes(SIG));
    expect(ok).toBe(true);
  });

  it("rejects verification when the message is tampered with", async () => {
    const pk = strToPubkey(PUBKEY_STR);
    const tampered = utf8ToBytes(MESSAGE);
    tampered[0] ^= 0xff; // flip one byte
    const ok = await verify(pk, tampered, hexToBytes(SIG));
    expect(ok).toBe(false);
  });
});
