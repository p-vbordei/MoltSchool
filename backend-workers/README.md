# backend-workers

A second, independent implementation of the Kindred HTTP API — Hono on
Cloudflare Workers, Neon Postgres over `@neondatabase/serverless`, TypeScript
strict mode, no ORM. It serves the exact same routes, status codes, and JSON
shapes as `backend/` (FastAPI/Python), against the **same** database.

It exists to prove Kindred's backend logic isn't tied to one language or one
runtime — and to give you a Node-native, edge-deployable option alongside the
Python one. Neither is "the real one." Pick whichever fits your ops model;
both are held to the same contract.

## How it relates to `backend/`

- **Schema:** `backend/`'s Alembic migrations are the *only* schema owner.
  This package never creates or alters a table — it only reads/writes rows
  in tables Alembic already built, with parameterized raw SQL (`src/db.ts`).
  Point both backends at one Postgres (Neon or otherwise) and they
  interoperate directly: an artifact published through FastAPI is
  immediately readable through Workers, a blessing recorded through Workers
  is immediately visible through FastAPI, and so on — same rows, same DB.
- **Business logic is hand-ported, not shared.** Every module here
  (`crypto.ts`, `sanitizer.ts`, `librarian.ts`, `policy.ts`, `audit.ts`, each
  file under `src/routes/`) mirrors a specific Python module byte-for-byte in
  behavior (canonical JSON, ed25519 signing, injection regexes,
  lexical retrieval, membership/expiry policy, audit sequencing). There is no
  code sharing between the two languages — a change to a business rule in
  one backend has no effect on the other unless someone also edits this
  side. The **`contract-tests/`** suite at the repo root is what catches that
  drift: it fires the same requests at both backends and asserts identical
  responses. Any change to business logic in either backend should come with
  a contract-test assertion, not just a unit test here.
- **This backend is lexical-only.** `librarian.ts` also exports `cosine` and
  `retrieveTopK` (cosine-embedding scoring), unit-tested alongside the
  lexical path — but no route here ever calls them; `routes/ask.ts` always
  calls `retrieveTopKLexical`, and `routes/artifacts.ts` always inserts
  `embedding` as `null`. The embedding-cosine opt-in is real only on the
  Python backend (`backend/src/kindred/embeddings`); it was never wired up
  on this side. Treat `cosine`/`retrieveTopK` as dead-but-tested code, not a
  working feature.
- **Rate limiting is genuinely different** (`src/ratelimit.ts`): FastAPI
  keeps in-process sliding-window buckets (meaningless across Workers'
  stateless isolates), so this backend uses a fixed-window counter table
  (`rate_limit_counters`) in the shared Neon DB instead. `contract-tests/`
  deliberately does not assert cross-backend equality here — see its
  README. Two things worth knowing about that table:
  - **Fixed-window ceiling:** a burst straddling a window boundary can let
    up to ~2x the configured limit through in the worst case (documented in
    the migration and in `src/ratelimit.ts`; upgrade path is a weighted
    sliding window if that ceiling ever matters).
  - **Unbounded growth:** every `(bucket_key, window_start)` pair gets its
    own row, forever — nothing deletes old rows. `hitAndCount` runs a cheap,
    probabilistic sweep (`DELETE ... WHERE window_start < now() - 2h`, ~1%
    of requests) to keep this from growing without bound in the shared
    production DB; see the `ponytail:` comment in `src/ratelimit.ts`.

## Run it locally

Requires `DATABASE_URL` (a Postgres connection string — Neon or otherwise,
already migrated by `backend/`'s Alembic) and `FACILITATOR_SIGNING_KEY_HEX`
(the **same** 64-hex value `backend/.env` uses, so a signature made by one
backend verifies under the other).

Create `backend-workers/.dev.vars` (already gitignored — never commit it):

```
DATABASE_URL=postgresql://user:pass@host/db?sslmode=require
FACILITATOR_SIGNING_KEY_HEX=<same 64-char hex as backend/.env's KINDRED_FACILITATOR_SIGNING_KEY_HEX>
```

This backend is lexical-only retrieval (deterministic integer scoring in app
code, no AI, no API key, no per-query cost) with no config switch — there is
no `EMBEDDING_PROVIDER` or `OPENAI_API_KEY` var here to set. If you want
cosine-embedding retrieval, that only exists on the Python backend
(`backend/`, via `KINDRED_EMBEDDING_PROVIDER=openai` — see its README).

```bash
npm install
npm run dev          # wrangler dev, defaults to :8787 — pass --port to change
curl http://localhost:8787/healthz   # {"status":"ok"}
```

## Test

```bash
npm test             # vitest — unit tests for every src/ module + route tests
npm run typecheck    # tsc --noEmit, strict mode
```

`test/db.test.ts` has one integration case gated on `TEST_DATABASE_URL` (a
live Postgres, skipped if unset) — everything else runs offline against
Miniflare, no network or DB required.

The suite that actually matters for "does this still agree with FastAPI" is
one level up: `contract-tests/` runs the full HTTP contract (plus explicit
cross-backend interop tests — publish/bless/ask through one backend,
observe through the other) against both backends over one live database.
See [`../contract-tests/README.md`](../contract-tests/README.md).

## Deploy

```bash
npx wrangler secret put DATABASE_URL
npx wrangler secret put FACILITATOR_SIGNING_KEY_HEX
npx wrangler deploy
```

Full walkthrough (creating the Neon project, running Alembic once, the web
UI's OpenNext deploy, and the two operational caveats worth knowing about):
[`../docs/deployment.md`](../docs/deployment.md).
