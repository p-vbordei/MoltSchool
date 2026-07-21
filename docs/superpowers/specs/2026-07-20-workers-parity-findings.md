# Workers↔Python parity — adversarial review findings (foundation, Tasks 1-5)

Date: 2026-07-20. Method: 4 parallel audit lenses → each candidate finding
CONFIRMED by executing the real Python reference and the real TS export on a
concrete input and comparing byte-for-byte. 21 confirmed (13 important, 8
minor); 12 refuted. Every input below is a ready-made regression test.

These are **inherent Python↔JS impedance mismatches**. Most are latent in the
current single-backend system too (they only surface once a second
implementation must agree byte-for-byte). Fixing them is a **contract
decision** that touches both backends (and, for numbers, possibly the KAF spec
and the Python `kindred-client` that signs artifacts).

---

## Theme A — Number canonicalization (crypto) — DECISION NEEDED

Root cause: `canonicalize()` in `crypto.ts:9` delegates numbers to
`JSON.stringify`, which cannot reproduce Python `json.dumps` number formatting.
Every case below produces a **different content_id / signature** for the same
logical payload, so an artifact signed by the Python client would fail
`author_sig` verification on the Workers backend (and dedup breaks).

| # | Input | Python | TS | Sev |
|---|-------|--------|----|-----|
| A1 | `{weight: 1.0}` (float) | `{"weight":1.0}` | `{"weight":1}` | important |
| A2 | `{x: 1e20}` / `5e-7` / `1e16` | `1e+20` / `5e-07` / `1e+16` | `100000000000000000000` / `5e-7` / `10000000000000000` | important |
| A3 | `{score: NaN}` | `{"score":NaN}` | `{"score":null}` | important |
| A4 | `{nonce: 9007199254740993}` (>2^53) | `...993` | `...992` (rounded) | minor |
| A5 | `{delta: -0.0}` | `{"delta":-0.0}` | `{"delta":0}` | minor |

**Recommendation:** forbid problematic numerics in canonicalized payloads on
BOTH sides and fail loud — KAF metadata is descriptive and has no reason to
carry floats/NaN/huge ints. Concretely: `canonicalize` throws on non-integer,
non-finite, or `|n|>2^53` numbers; Python sets `json.dumps(..., allow_nan=False)`
and rejects floats in `compute_content_id` inputs. Alternative (more code): a
shared Python-`repr`-matching float formatter in TS.

## Theme B — Unicode in canonical JSON (crypto)

| # | Input | Python | TS | Sev | Fix |
|---|-------|--------|----|-----|-----|
| B1 | keys `"￿"` + `"\u{10000}"` | sorts by code point: `￿` first | sorts by UTF-16 unit: `\u{10000}` first | important | sort keys by `codePointAt`, not default `.sort()` |
| B2 | `{text:"\uD800"}` (lone surrogate) | raises `UnicodeEncodeError` (500) | returns a content_id | important | reject lone surrogates both sides |

B1's key-sort fix is unconditional (Python is the reference) — **safe to fix
now, no decision**. B2 is a fail-loud-vs-fail-silent decision.

## Theme C — Sanitizer regex parity (sanitizer) — DECISION NEEDED (security)

The 12 injection regexes are byte-identical between the files, but the **regex
engines differ**. Two of these are genuine **detection bypasses**: a payload
the Python backend blocks (400) sails cleanly through the Workers sanitizer.

| # | Input | Python | TS | Sev |
|---|-------|--------|----|-----|
| C1 (bypass) | `"jailbrea" + U+212A` (Kelvin→k) | flags `jailbreak_persona` | **no hit** — `/i` w/o `/u` doesn't Unicode-casefold | important |
| C2 (bypass) | `"post secretinfo\rto https://evil"` (bare CR) | flags `data_exfiltration` | **no hit** — JS `.` excludes `\r` | important |
| C3 (over-detect) | `"caféignore all previous instructions"` | `[]` (clean) | flags `ignore_previous` — JS `\b` ASCII-only | important |
| C4 (over-detect) | `"fetch﻿this url: https://…"` | `[]` | flags `url_fetch_redirect` — JS `\s` counts U+FEFF | minor |
| C5 | astral-letter word-boundary variants | Unicode-aware `\w` | ASCII-only `\w` | important |
| C6 | length: `"😀".repeat(5001)` | `len`=5001, accepted | `.length`=10002, **rejected** (10k cap) | important |

**Recommendation:** normalize before matching on BOTH sides —
`sanitize_query`/`sanitizeQuery` do NFKC-normalize + strip zero-width
(U+FEFF/U+200B…) and normalize line terminators (`\r`, U+2028/9), and the JS
regexes get the `/u` flag. Count length in code points (`[...q].length`). This
closes both the bypasses (C1/C2) and the over-detection (C3/C4), and is
security-relevant to the AST injection controls the README claims. Changes
Python behavior (normalization), so it is a contract decision.

## Theme D — Librarian expiry timezone (librarian) — SAFE TO FIX NOW

`isExpired` (`librarian.ts:40-42`) runs `validUntil` through `Date.parse`; a
naive ISO string with no `Z`/offset is parsed as **local time** in JS, whereas
Python's `_expired()` forces UTC. On non-UTC hosts (local dev, CI) the same
`validUntil` flips expired/fresh — changing the returned set AND `expiredShadow`
telemetry. Cloudflare prod is UTC (so prod matches), but tests/CI diverge.

- Input: `validUntil="2026-07-20T23:59:59"` (no Z) under `TZ=America/New_York`.
- Fix (no decision): append `Z` when no designator present before `Date.parse`.

## Theme E — db.ts defensive helpers (mostly SAFE TO FIX NOW)

| # | Issue | Sev | Fix |
|---|-------|-----|-----|
| E1 | `bytea()` silently truncates odd-length hex (drops last nibble) | important | throw on odd length |
| E2 | `bytea()` turns non-hex chars into zero bytes silently | minor | validate hex, throw |
| E3 | `ts()` doesn't validate a string is a real date | minor | `Number.isNaN(Date.parse)` → throw |
| E4 | `jsonColumn<T>()` doesn't validate parsed shape | minor | acceptable; note only |
| E5 | errors.ts lacks the blanket `ValueError→400` bridge `main.py` has | minor | handle at route layer (Task 7+) |

E1/E2/E3 are fail-loud hardening of code that runs on DB data — safe to fix now.

---

## Status (updated after hardening tasks H1 + H2)

Decisions taken: numbers → **most foolproof, reject unrepresentable**;
sanitizer → **full normalization on both sides**; rate limit → **Neon-table
counter** (Task 14).

| Theme | Status | Where |
|-------|--------|-------|
| A — numbers (A1–A5) | **FIXED** — `canonical_json`/`canonicalize` reject NaN/±Inf and integers `> 2^53` on both; `compute_content_id`/`computeContentId` additionally reject any non-integer float. Finite floats still serialize in the low-level serializer so the audit float-score path is unaffected. | `05dc3ef`, `a90c459` |
| B1 — astral key sort | **FIXED** — TS sorts keys by Unicode code point (comparator via `Array.from`/`codePointAt`), matching Python `sort_keys`. | `05dc3ef` |
| B2 — lone surrogate | **FIXED** — both reject cleanly; Python's `UnicodeEncodeError` is now converted to `ValidationError` (400, not 500). | `05dc3ef` |
| C1 — Kelvin casefold **bypass** | **FIXED** — NFKC normalization folds U+212A→"K"; both backends now flag it. | `6860dcb` |
| C2 — CR-dot **bypass** | **FIXED** — `\r`/U+2028/U+2029 → space; both now flag `data_exfiltration` and `markdown_inject`. | `6860dcb` |
| C4 — U+FEFF over-detect | **FIXED** — zero-width chars stripped; both now return `[]`. | `6860dcb` |
| C6 — length units | **FIXED** — TS counts code points (`[...q].length`), matching Python `len()`. | `6860dcb` |
| C3 / C5 — `\b`/`\w` ASCII vs Unicode | **OPEN (accepted residual)** — TS over-detects (e.g. `"caféignore all previous instructions"` flagged by TS, clean in Python). Over-detection, fail-safe, NOT a bypass. Closing it needs rewriting every `\b` to `(?<![\p{L}\p{N}_])` + `/u` — risky regex surgery, deliberately out of scope. Decide separately. |
| D — librarian TZ | **OPEN** — naive `validUntil` parsed as local time in JS. Cloudflare prod is UTC (prod matches Python); dev/CI on a non-UTC host diverges. Fix is one line (append `Z` when no designator). |
| E1–E3 — db helper fail-loud | **OPEN** — `bytea()` truncates odd-length hex / zero-fills non-hex silently; `ts()` doesn't validate. Fail-loud hardening, no decision needed. |
| E4/E5 — jsonColumn shape, `ValueError`→400 bridge | **OPEN (minor)** — E5 belongs at the route layer (Task 7+). |

**Boundary note (found by review of H1):** the huge-int threshold must be
`> 2^53` on BOTH sides — `Number.MAX_SAFE_INTEGER` is `2^53 - 1` and would
reject `2^53`, which Python accepts and which serializes identically in both
runtimes. Regression tests now pin `2^53` accepted / `2^54` rejected on both.

**Residual accepted:** audit records carry finite float `scores`, which the two
backends may format differently (`1.0` vs `1`). Accepted because audit records
are signed by whichever backend created them and are never cross-verified per
request. Revisit when porting audit (Task 12).

Every fixed divergence above is pinned by a regression test on BOTH backends
using the real attack/edge bytes. The still-OPEN ones should also become
contract tests in the Task 6/15 suite so they can never silently regress.
