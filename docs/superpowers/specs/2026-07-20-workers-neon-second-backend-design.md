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
| Embeddings         | OpenAI `text-embedding-3-small` | Same, via `fetch`                              |
| Vector search      | cosine in Python, top-k         | cosine in TS, top-k (same algorithm)           |
| Signing            | PyNaCl ed25519                  | `@noble/ed25519` (already a web dep)           |
| Rate limiting      | in-app counters                 | Workers Rate Limiting binding                  |
| Config/secrets     | env vars                        | Workers vars + secrets (`wrangler`)            |

**Query layer decision — raw SQL, not Drizzle.** Alembic already owns
the schema on the Python side. A second migration authority (Drizzle)
would conflict. The Workers side only reads/writes existing tables, so
parameterized raw SQL over the Neon driver is both the least code and
the correct call. Types are hand-written interfaces matching the tables.

**Embeddings compatibility.** `artifact.embedding` is a JSON column
(`list[float]`). The Workers side reads it as JSON and runs the same
cosine + top-k the librarian does, including the expiry / shadow-count
filter. Same OpenAI model, so vectors are comparable across both
backends writing to the same DB.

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
- Confirm Workers Rate Limiting binding covers the three limits the
  FastAPI side enforces (ask/min, contribute/hour, install/hour).
