# Authorization posture — Kindred backends (as of the Workers+Neon migration)

Date: 2026-07-21. Produced by the final adversarial review of the migration
branch. Both backends (`backend/` FastAPI, `backend-workers/` Hono) behave
identically on every row unless noted; the `contract-tests/` suite enforces it.

## Fixed on this branch (were live holes)

| Route | Was | Now |
|-------|-----|-----|
| `POST .../rollback` | owner pubkey parsed for format then **discarded** — anyone could roll back any kindred | requires `created_by == caller` (403 otherwise) |
| `POST /v1/ask/outcome` | **no auth at all** — anyone could inflate/deflate the trust signal | requires `X-Agent-Pubkey` matching the audit's asking agent |
| `POST .../invites` | any user could mint an invite to **any private kindred** (self-signed) → full read access | requires `created_by == caller` |
| `GET .../artifacts` (private) | **no auth** — anyone with a slug could enumerate a private kindred's artifacts | private → member+scope+expiry; public → open |

## Full authorization matrix

| Route | Mutating / private-read | Protection |
|-------|-------------------------|------------|
| `GET /healthz` | no | none (liveness) |
| `POST /v1/users` | mutating | none — self-serve registration |
| `GET /v1/users/by-pubkey/{pubkey}` | **private read (email)** | **none** — see Open #1 |
| `POST /v1/users/{id}/agents` | mutating | owner-attestation signature |
| `POST /v1/kindreds` | mutating | owner-pubkey header (format); self-serve create; `bless_threshold` bounds-checked both sides |
| `GET /v1/kindreds/{slug}` | metadata read | none — **intentionally open** (invite landing needs it pre-join); exposes only slug/name/description/threshold/is_public |
| `POST .../install` | mutating | public-kindred-only (403 if private) |
| `POST .../invites` | mutating | owner-of-kindred + issuer signature |
| `POST /v1/join` | mutating | invite-token usability + agent accept-signature |
| `POST .../leave` | mutating | agent-pubkey; deletes only own membership |
| `POST .../artifacts` | mutating (write) | author signature only — **no membership check** — see Open #2 |
| `GET .../artifacts` | private read | private → member+scope+expiry; public → open |
| `POST .../artifacts/{cid}/bless` | mutating (trust signal) | signer signature only — **no membership check** — see Open #2 |
| `GET .../health` | private read | member+scope+expiry — always |
| `POST .../ask` | private read | member+scope+expiry; `k` bounds-checked both sides |
| `POST /v1/ask/outcome` | mutating | agent must own the referenced audit |
| `POST .../rollback` | mutating | owner-of-kindred |

## Open items — product decisions, NOT regressions (pre-existing, identical on both backends)

**Open #1 (Important): `GET /v1/users/by-pubkey/{pubkey}` returns `email` with no auth.**
A pubkey is public, so anyone can resolve any registered user's email + display
name. Same family as the fixes above (private data, no gate). Options: require a
proof-of-possession signature, or drop `email` from the response. Needs a caller
trace (CLI/web) before changing the response shape.

**Open #2 (Important): private kindreds are now read-locked but upload/bless stay
open to any keypair.** A non-member with two fresh keys can upload an artifact
into a private kindred and self-bless it to the default threshold (2) so it
surfaces as `class-blessed` to real members via `/ask`. Documented in-code as
"v0 has no self-blessing restriction." The read is now private; the write
surface is not. Fix (or explicit decision): gate `POST .../artifacts` and
`.../bless` on membership for private kindreds.

## Minor cross-backend divergences on adversarial input (all safe-direction: Workers stricter, never a bypass; none exercised by the contract suite)

- **M1**: whitespace-padded / leading-`+` numeric strings (`" 5 "`, `"+5"`) — pydantic coerces and accepts; Workers 422s. The one that flips a success outcome.
- **M2**: out-of-range integral float echoes `input: 0.0` (FastAPI) vs `0` (Workers) in the 422 body. Cosmetic.
- **M3**: malformed-*hex* pubkey → different 401 message (`bytes.fromhex` vs `@noble` wording); both still 401.
- **M4**: multi-field validation — FastAPI emits multiple `detail` entries, Workers returns on the first. Both 422.
- **M5**: `rejectHugeIntLiterals` scans the whole body, not just `metadata`/`scope` — latent, harmless today (siblings are strings).

These are worth a parity-tightening pass if the "byte-identical on all input" bar
is to hold for adversarial input too; none is a security issue.
