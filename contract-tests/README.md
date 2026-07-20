# contract-tests

HTTP contract-test harness for the Kindred backend. This is the drift guard
between the two backend implementations (FastAPI today, Cloudflare Workers
later): the same suite of requests, with real ed25519 signatures, run against
every base URL in `BACKENDS` and asserted to behave identically.

Only FastAPI exists right now, so `BACKENDS` has one entry — but the suite is
structured so that adding a second URL (once `backend-workers` implements the
routes) starts enforcing agreement between the two without changing a line of
test code.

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
- `POST /v1/kindreds/{slug}/artifacts`, `GET /v1/kindreds/{slug}/artifacts`
  (content-addressed upload + idempotent re-upload + list round-trip)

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

## Running against both backends (once Workers implements the routes)

```bash
cd backend-workers && npm run dev &   # or wrangler dev, on its own port
BACKENDS=http://127.0.0.1:8000,http://127.0.0.1:8787 npx vitest run
```

Both backends must point at the same shared Postgres for this to be a
meaningful drift check.
