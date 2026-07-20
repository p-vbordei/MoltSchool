# Design: Cloudflare Workers + Neon as a second backend method

Date: 2026-07-20

## Goal

Add a second way to run Kindred that lives entirely on Cloudflare
Workers + Neon Postgres, **without touching or retiring the existing
FastAPI backend**. The old method (FastAPI, runnable on Railway / Fly /
locally / a container) stays as-is; the new method (Hono on Workers)
runs alongside it. Both speak the same HTTP contract and read/write the
same database, so any agent, CLI, or web client can hit either.

## Non-goals

- Not rewriting the whole system. Only the backend gets a second
  implementation; `backend/` (FastAPI) is left untouched.
- Not introducing R2, a queue, cron, or any Workers feature the current
  design doesn't already need.
- Not making Drizzle (or any second tool) own the schema. Alembic stays
  the single schema owner.

## Architecture

Two backend implementations, one HTTP contract, one database:

```
                 ┌───────────────────────┐
   CLI / plugin  │  Kindred HTTP contract │
   / web  ─────► │  (identical surface)   │
                 └───────────┬───────────┘
             ┌───────────────┴───────────────┐
             ▼                                ▼
   backend/  (FastAPI, Python)      backend-workers/  (Hono, TS)
   runs on Node/uvicorn anywhere    runs on Cloudflare Workers
             │                                │
             └──────────────┬─────────────────┘
                            ▼
                  Neon Postgres (single DB)
        schema owned + migrated by Alembic (from backend/)
```

- **Single source of truth: one Neon database.** Both backends point at
  the same Neon Postgres. No data divergence, coexistence is real.
- **Schema ownership: Alembic only.** The Workers backend assumes the
  schema already exists; it never migrates. To stand up a fresh Neon DB
  you run the existing Alembic migrations once (from `backend/`).
- **Object bodies stay in Postgres (BYTEA).** Reuse the existing
  `artifact_bodies` table (`PostgresObjectStore` in the FastAPI code).
  No R2, no MinIO on the Workers path.

## backend-workers/ (the new method)

Hono app on Workers. Mirrors the FastAPI route surface 1:1.

| Concern            | FastAPI (existing)              | Workers (new)                                  |
|--------------------|---------------------------------|------------------------------------------------|
| HTTP framework     | FastAPI + uvicorn               | Hono                                           |
| DB access          | SQLAlchemy async + asyncpg      | `@neondatabase/serverless` (HTTP), raw SQL     |
| Query style        | ORM                             | Parameterized tagged-template SQL (no ORM)     |
| Object store       | `artifact_bodies` BYTEA         | Same table, raw SQL                            |
| Retrieval scoring  | lexical, integer-only, in app code | same algorithm, same golden vectors        |
| Top-k / expiry / shadow | pure function over scored rows | pure function over scored rows (same algorithm) |
| Embeddings (opt-in) | OpenAI `text-embedding-3-small` | Not implemented — `librarian.ts` exports a unit-tested `cosine`/`retrieveTopK` pair, but no route calls them; this backend is lexical-only in practice (see "Open items" below) |
| Signing            | PyNaCl ed25519                  | `@noble/ed25519` (already a web dep)           |
| Rate limiting      | in-app counters                 | Neon counter table (see below), not the Workers Rate Limiting binding |
| Config/secrets     | env vars                        | Workers vars + secrets (`wrangler`)            |

**Query layer decision — raw SQL, not Drizzle.** Alembic already owns
the schema on the Python side. A second migration authority (Drizzle)
would conflict. The Workers side only reads/writes existing tables, so
parameterized raw SQL over the Neon driver is both the least code and
the correct call. Types are hand-written interfaces matching the tables.

**Retrieval: lexical scoring by default, embeddings opt-in.** The default
retrieval path needs no AI and costs nothing. Scoring is a deterministic,
**integer-only** lexical match computed in application code over a plain
`SELECT` — deliberately NOT Postgres full-text search, because it must run
identically on SQLite (the Python suite is SQLite in-memory; no Postgres or
docker in the dev environment) and on Postgres/Neon in production. At <1000
artifacts per kindred a full scan is fine — it is exactly what the cosine path
already did.

Algorithm (identical in both languages, pinned by shared golden vectors):
NFKC → lowercase → tokens via `\w+` (Python) / `/[\p{L}\p{N}_]+/gu` (TS — JS
`\w` is ASCII-only and would silently diverge). Per distinct query token, add
the highest field weight it appears in: `logical_name` 3, `tags` 2, body
(first 1024 bytes) 1. Sort by score DESC, then `content_id` ASC as a
deterministic tiebreak. Zero-score artifacts are excluded.

Integer-only is deliberate: floats caused every confirmed cross-language
canonicalization divergence in this repo (see the parity findings), so an
integer score cannot diverge.

Retrieval is split in two:
1. **Scoring** — swappable (lexical by default, embedding-cosine opt-in).
2. **Top-k + validity filter + expired-shadow count** — a pure function over
   already-scored rows, identical in both languages, unit-testable everywhere.
   The subtle semantics live here and stay testable without a database.

`embedding_provider` is the seam: default `lexical` (no AI, no cost); set it to
`openai` to switch scoring to embedding cosine. The `artifact.embedding` JSON
column and the `EmbeddingProvider` protocol stay in place for that opt-in path
— nothing is deleted, it is simply no longer the default.

Artifacts also carry `body_content_id` (added by Alembic `0009`) so retrieval
can fetch the body text for scoring; rows predating that migration score from
`logical_name` + `tags` only until re-uploaded (graceful, not a failure).

**Signing compatibility.** Both backends load the same facilitator
ed25519 key (hex). Same key + same canonicalization → identical
signatures, so a page signed by one verifies under the other.

## Web (unchanged code, second deploy target)

The Next.js app is one codebase with two deploy targets — no
duplication:

- Existing: `next start` (Railway or anywhere Node runs). Kept.
- New: `@opennextjs/cloudflare` build → Workers. OpenNext is a build
  adapter; it does not change application code.

## Keeping the two backends honest

One **HTTP-level contract test suite**, base-URL parameterized, run
against both backends. If they diverge in behavior, the suite fails.
This is the mechanism that lets business logic live in two languages
without silently drifting. It seeds a temp schema on a throwaway DB
(or a Neon branch), runs the same requests against each backend, and
asserts identical responses.

## The one real cost

Business logic exists in two languages (Python + TS). Every new rule is
written twice and covered by the contract suite. Acceptable because the
"heavy" logic is small (cosine, ranking, expiry, bless thresholds —
~150 lines); the rest is CRUD wiring that shrinks in Hono + raw SQL.

If the project ever wants to drop Python, the Workers TS impl can become
the single backend — but that is out of scope now (YAGNI).

## Testing

- **Contract suite (primary):** HTTP-level, both backends, identical
  assertions. Guards against drift.
- **Workers unit tests:** cosine + top-k + expiry filter, canonicalization
  + signing, in `backend-workers/` via `vitest` (`@cloudflare/vitest-pool-workers`).
- FastAPI's existing pytest suite is untouched and still runs.

## Rollout

1. `backend-workers/` reaches contract parity (suite green against both).
2. Point the FastAPI backend at Neon (env var only) so both share one DB.
3. Add the OpenNext deploy target to `web/`.
4. Document both deploy paths (`docs/deployment.md`): FastAPI-anywhere
   and Workers+Neon.

## Open items to verify during implementation

- Exact canonicalization bytes must match between PyNaCl and
  `@noble/ed25519` paths (test with a known page + signature).
- Confirm the Neon free tier's autosuspend cold-start latency is
  acceptable for `kin ask`; note it if not.
- ~~Confirm Workers Rate Limiting binding covers the three limits the
  FastAPI side enforces (ask/min, contribute/hour, install/hour).~~
  Resolved during implementation: it doesn't — the binding's `simple.period`
  only accepts 10 or 60 seconds, and the contribute/install limits are
  per-HOUR. Implemented instead as a fixed-window counter table in the
  shared Neon DB (`rate_limit_counters`, `backend-workers/src/ratelimit.ts`).
- Embeddings opt-in on the Workers side (row above) was never implemented —
  `EMBEDDING_PROVIDER`/`OPENAI_API_KEY` config and the `fetch`-based call
  described above don't exist in `backend-workers/src/`. If cosine retrieval
  is ever needed there, `librarian.ts`'s existing `cosine`/`retrieveTopK`
  would need a route to call them and an `Env` field to select them.
