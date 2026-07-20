# contract-tests

HTTP contract-test harness for the Kindred backend. This is the drift guard
between the two backend implementations (FastAPI today, Cloudflare Workers
later): the same suite of requests, with real ed25519 signatures, run against
every base URL in `BACKENDS` and asserted to behave identically.

Two backends exist today — `backend/` (FastAPI) and `backend-workers/` (Hono
on Cloudflare Workers) — and the suite is structured so that running it with
both URLs in `BACKENDS` enforces agreement between them without changing a
line of test code: each assertion is written once, against a fixed expected
shape, and every backend listed must satisfy it.

## How it works

- `crypto.ts` — copied from `backend-workers/src/crypto.ts` (canonical JSON,
  `computeContentId`, ed25519 sign/verify/keypair generation). Not
  re-derived — this is the already-proven mirror of
  `backend/src/kindred/crypto/*.py`.
- `fixtures.ts` — HTTP helpers mirroring
  `cli/src/kindred_client/api_client.py` request-for-request (same body
  shapes, same header names, same signed payloads): register user → register
  agent → create kindred → issue invite → join, plus artifact
  build/upload/list. Every identifier that must be unique in the DB
  (`users.email`, `kindreds.slug`, agent/owner pubkeys) is generated fresh
  per call via `uniqueSuffix()`, so the suite is safe to run any number of
  times against the same persistent database.
- `contract.test.ts` — `describe.each(BACKENDS)` runs the same assertions
  against every backend. Server-generated values that legitimately differ
  per backend/run (ids, timestamps, tokens) are matched by **shape** via
  vitest's asymmetric matchers (`expect.stringMatching(UUID_RE)`, etc.);
  everything the test itself supplied (email, slug, pubkey, display name) is
  matched **exactly**. Because every backend must satisfy the same fixed
  expected shape, agreement between backends follows by transitivity — no
  separate pairwise response-diffing step is needed.

## Endpoints covered

- `GET /healthz`
- `POST /v1/users`, `GET /v1/users/by-pubkey/{pubkey}`
- `POST /v1/kindreds`, `GET /v1/kindreds/{slug}`
- `POST /v1/users/{user_id}/agents` (owner-attested agent registration)
- `POST /v1/kindreds/{slug}/invites`, `POST /v1/join` (owner- and
  agent-signed invite issuance/redemption)
- `POST /v1/kindreds/{slug}/install` (public, unauthenticated install-count bump)
- `POST /v1/kindreds/{slug}/leave` (agent-signed membership removal)
- `POST /v1/kindreds/{slug}/artifacts`, `GET /v1/kindreds/{slug}/artifacts`
  (content-addressed upload + idempotent re-upload + list round-trip)
- `POST /v1/kindreds/{slug}/artifacts/{content_id}/bless` (signer-attested blessing)
- `POST /v1/kindreds/{slug}/ask` (retrieval + policy + framing + audit)
- `POST /v1/ask/outcome` (outcome telemetry -> `outcome_uses`/`outcome_successes`)
- `GET /v1/kindreds/{slug}/health` (network-health aggregates — floats/percentiles)
- `POST /v1/kindreds/{slug}/rollback` (event-log replay/undo)

## Running against FastAPI

```bash
cd backend && uv run uvicorn kindred.api.main:app --port 8000 &
# wait for it to come up:
until curl -sf http://127.0.0.1:8000/healthz >/dev/null; do sleep 1; done

cd contract-tests
npm install
BACKENDS=http://127.0.0.1:8000 npx vitest run
```

FastAPI picks up `backend/.env` automatically (Neon `KINDRED_DATABASE_URL`,
`KINDRED_OBJECT_STORE_ENDPOINT=postgres`,
`KINDRED_FACILITATOR_SIGNING_KEY_HEX`, `KINDRED_EMBEDDING_PROVIDER=lexical`)
— no env vars need to be passed to the test run itself. Retrieval is lexical
in this mode, so no `OPENAI_API_KEY` is required.

The suite is safe to run repeatedly against the same database — every run
mints fresh emails/slugs/keypairs.

## Running against both backends

```bash
cd backend && uv run uvicorn kindred.api.main:app --port 8000 &
cd backend-workers && npx wrangler dev --port 8787 &
cd contract-tests && BACKENDS=http://127.0.0.1:8000,http://127.0.0.1:8787 \
  WORKERS_BASE_URL=http://127.0.0.1:8787 npx vitest run
```

Both backends must point at the same shared Postgres (`backend/.env`'s
`KINDRED_DATABASE_URL` and `backend-workers/.dev.vars`'s `DATABASE_URL` —
same value, same `FACILITATOR_SIGNING_KEY_HEX`) for this to be a meaningful
drift check. `WORKERS_BASE_URL` also gates the Task 14 rate-limit and Task 15
cross-backend interop tests below — set it whenever the Workers backend is
one of the two.

## Cross-backend interop (Task 15)

Every `describe.each(BACKENDS)` assertion above proves each backend, run
alone, satisfies the same shape — agreement follows by transitivity, but
that's a weaker claim than "these two backends genuinely share one live
database" (a backend accidentally pointed at a different DB would still
pass). A separate suite, gated on `WORKERS_BASE_URL` plus a FastAPI entry in
`BACKENDS`, writes through **one** backend and reads through the **other**
inside a single test:

- Publish an artifact via FastAPI, read it back via Workers' `GET
  .../artifacts` (and the reverse) — same `content_id`, `tier`, and every
  other field.
- Bless via one backend, confirm the `tier`/`blessings_count` flip is
  visible via the other (both directions).
- `/ask` via one backend retrieves an artifact published via the other.

This only produces the expected concrete values if both base URLs are
talking to the same live Postgres — the actual payoff of the shared-DB
architecture, not just "both backends behave the same."

## Rate limiting (Workers-only)

`backend-workers/src/ratelimit.ts` has no FastAPI counterpart worth asserting
cross-backend equality against (different mechanisms entirely — see
`.superpowers/sdd/task-13-14-brief.md`). Its assertions are gated behind a
separate env var and skipped unless it's set:

```bash
WORKERS_BASE_URL=http://127.0.0.1:8787 BACKENDS=... npx vitest run
```

These tests deliberately exceed the default `/install` per-IP hourly limit,
which persists in the shared `rate_limit_counters` table across runs within
the same clock hour — a `beforeAll` (gated on `TEST_DATABASE_URL`, same as
the direct-DB check above) deletes that bucket's rows (`bucket_key like
'install:%'` only — not the whole table, so a run accidentally pointed at
the wrong database can't wipe unrelated rate-limit state) at suite start so
a rate-limit run doesn't leave the pre-existing `/install` assertions flaky
for the rest of the hour.

Both the rate-limiting block and the Task 15 interop block above are gated
on `WORKERS_BASE_URL`/`CAN_RUN_INTEROP` via `describe.skipIf` — a run without
`WORKERS_BASE_URL` set reports green with those tests silently absent rather
than failing. `vitest run` prints a `console.warn` banner at startup for
each skipped block so that absence is visible in the run's output instead of
just a smaller passed-test count.

## Continuous integration

**This suite is NOT run on the pull-request path.** It needs a live shared
Postgres plus both backend servers running at once, which the offline
per-package CI jobs (`backend-ci`, `cli-ci`, `web-ci`, `backend-workers-ci`)
deliberately don't provision. Instead it runs via
[`.github/workflows/contract-tests.yml`](../.github/workflows/contract-tests.yml),
which is manually dispatchable (Actions -> contract-tests -> Run workflow)
and scheduled daily, against a database supplied via two repo secrets:

- `CONTRACT_TEST_DATABASE_URL` — a Postgres connection string (Neon or
  otherwise) already migrated by Alembic; the workflow also re-runs `alembic
  upgrade head` against it (idempotent) before starting either server.
- `CONTRACT_TEST_SIGNING_KEY_HEX` — a 64-char hex facilitator signing key,
  used as both backends' `FACILITATOR_SIGNING_KEY_HEX`.

Neither secret is configured in this repo yet, so the workflow will fail its
own secret-presence check until an operator adds them — this file documents
the wiring, it does not claim the workflow has been run successfully end to
end.
