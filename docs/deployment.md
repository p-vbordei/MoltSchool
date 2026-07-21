# Deployment

Kindred's backend logic ships as **two independent implementations** —
`backend/` (FastAPI/Python) and `backend-workers/` (Hono/TypeScript on
Cloudflare Workers) — that read and write the **same** Postgres schema.
Whichever path(s) you deploy, there is exactly one schema owner: `backend/`'s
Alembic migrations. You run them once against your database; after that,
either backend (or both, at once, against the same DB) works.

Two supported deploy paths:

- **Path A — FastAPI anywhere.** Node-less: just Python + `uv`/Docker. Runs
  on Railway, Fly, a bare VM, any container host. This is what's live today
  (see "Live deployment" in the root `README.md`).
- **Path B — Workers + Neon.** `backend-workers/` deployed to Cloudflare's
  edge via `wrangler`, `web/` deployed via OpenNext, both against a
  [Neon](https://neon.tech) serverless Postgres.

They aren't mutually exclusive — `contract-tests/` runs both at once against
one shared database precisely to prove they interoperate (an artifact
published through one is immediately readable through the other; see
`contract-tests/README.md`).

Two operational caveats worth reading before you rely on either path in
production: see "Known operational caveats" at the end of this doc.

---

## Path A: FastAPI anywhere (current live deployment: Railway)

This project is deployed to [Railway](https://railway.com) as 4 services
on a single project. This section covers (a) the architecture, (b) how to
redeploy or stand up a fresh copy, and (c) the seven failure modes we
hit on first deploy so you don't repeat them. None of this is
Railway-specific in principle — the same Dockerfile (`backend/Dockerfile`)
runs `alembic upgrade head && uvicorn ...` on any container host, and
`uv run uvicorn kindred.api.main:app` runs directly on any machine with
Python + `uv` and no Node.js at all.

**Live project id:** `76eb1167-4e23-40bc-8524-89f3d7a17e96`
(`Vlad Bordei's Projects` workspace).

## Service topology

| Railway service   | Source          | Port (internal) | Public domain                                              |
|-------------------|-----------------|-----------------|------------------------------------------------------------|
| `Postgres-EBkW`   | managed plugin  | 5432            | internal only (`postgres-ebkw.railway.internal`)           |
| `kindred-backend` | `backend/`      | 8080 (auto)     | https://kindred-backend-production-4024.up.railway.app     |
| `kindred-web`     | `web/`          | 3000            | https://kindred-web-production.up.railway.app              |
| `kindredformat`   | `kindredformat/`| 3000            | https://kindredformat-production.up.railway.app            |

All three application services:
- Builder: `DOCKERFILE` (not Railpack)
- Root directory: the service's folder (e.g. `/backend`) — set via
  `serviceInstanceUpdate(rootDirectory: ...)` mutation on create
- Dockerfile path: `Dockerfile` (relative to the root directory)

The backend's `$PORT` is injected by Railway (currently 8080) and the
Dockerfile binds uvicorn to it via `${PORT:-8000}` in the `CMD`. Don't
set `PORT` manually on the service — Railway's router expects its own
value.

## Environment variables

### `kindred-backend`

| Variable                              | Value                                                              |
|---------------------------------------|--------------------------------------------------------------------|
| `KINDRED_DATABASE_URL`                | `${{Postgres-EBkW.DATABASE_URL}}` (automatic reference)            |
| `KINDRED_OBJECT_STORE_ENDPOINT`       | `postgres` (stores bodies in Postgres — see "Storage" below)       |
| `KINDRED_OBJECT_STORE_ACCESS_KEY`     | (omit — not needed in `postgres` mode)                             |
| `KINDRED_OBJECT_STORE_SECRET_KEY`     | (omit — not needed in `postgres` mode)                             |
| `KINDRED_OBJECT_STORE_BUCKET`         | (omit — not needed in `postgres` mode)                             |
| `KINDRED_FACILITATOR_SIGNING_KEY_HEX` | 64-char hex — `python3 -c 'import secrets;print(secrets.token_hex(32))'` |
| `KINDRED_ENV`                         | `prod`                                                             |
| `KINDRED_EMBEDDING_PROVIDER`          | `lexical` (default — omit to get it). Deterministic integer scoring in app code, no AI, no API key. Set to `openai` + add `KINDRED_OPENAI_API_KEY` only if you want cosine-embedding retrieval instead. |
| `RAILWAY_DOCKERFILE_PATH`             | `Dockerfile`                                                       |

`config.py` auto-rewrites the sync `postgresql://` URL Railway provides
to `postgresql+asyncpg://` — no manual transformation needed.

### `kindred-web`

| Variable                  | Value                                                       |
|---------------------------|-------------------------------------------------------------|
| `NEXTAUTH_URL`            | `https://kindred-web-production.up.railway.app`             |
| `NEXTAUTH_SECRET`         | 64-char hex                                                 |
| `KINDRED_BACKEND_URL`     | `https://kindred-backend-production-4024.up.railway.app`    |
| `NEXT_TELEMETRY_DISABLED` | `1`                                                         |
| `RAILWAY_DOCKERFILE_PATH` | `Dockerfile`                                                |
| `PORT`                    | `3000`                                                      |
| `GITHUB_ID`               | (placeholder — create a GitHub OAuth App and set real ID)   |
| `GITHUB_SECRET`           | (placeholder — set alongside `GITHUB_ID`)                   |
| `GOOGLE_ID`               | (optional — Google OAuth button hidden if unset)            |
| `GOOGLE_SECRET`           | (optional — set alongside `GOOGLE_ID`)                      |

### `kindredformat`

| Variable                  | Value        |
|---------------------------|--------------|
| `RAILWAY_DOCKERFILE_PATH` | `Dockerfile` |
| `PORT`                    | `3000`       |

## Storage

Artifact bodies can live in one of three backends, picked by the value of
`KINDRED_OBJECT_STORE_ENDPOINT`:

| Endpoint value                | Backend               | When to use                                       |
|-------------------------------|-----------------------|---------------------------------------------------|
| `memory`, empty, ends in `:0` | `InMemoryObjectStore` | Local dev, tests. **Lost on every restart.**       |
| `postgres` or `pg`            | `PostgresObjectStore` | **Recommended for small/medium teams.** Bodies as BYTEA in the same DB you already pay for. Zero extra infra. |
| Anything else                 | `MinioObjectStore`    | S3-compatible: MinIO service, Cloudflare R2, AWS S3, Backblaze B2. Use when bodies get large or you want to scale storage independently. |

Switching is a single env-var change. Adapters share one `ObjectStore`
protocol (`backend/src/kindred/storage/object_store.py`).

### Recommended: Postgres object store (zero extra cost)

For teams under ~1 GB of total artifact body storage (markdown-sized
patterns are typically 1-50 KB each → ~20k artifacts before you hit 1 GB),
store bodies directly in the Postgres you already run. No new service, no
new volume, no new failure modes.

**On `kindred-backend` (Railway service), set a single env var:**

```
KINDRED_OBJECT_STORE_ENDPOINT=postgres
```

You can remove `KINDRED_OBJECT_STORE_ACCESS_KEY`,
`KINDRED_OBJECT_STORE_SECRET_KEY`, and `KINDRED_OBJECT_STORE_BUCKET` —
they're ignored in this mode (and optional in `Settings` now).

**Run migrations:** the `artifact_bodies` table comes from Alembic
migration `0008_artifact_bodies.py`. It runs automatically on backend
startup (via the Dockerfile's `alembic upgrade head`). No manual SQL.

**Redeploy `kindred-backend`.** Next artifact upload writes to Postgres.
Redeploys preserve bodies because Postgres-backed volume already does.

**Smoke test:**

```bash
export KINDRED_BACKEND_URL=https://kindred-backend-production-4024.up.railway.app

INVITE=$(uv run python scripts/mint_invite.py --slug claude-code-patterns)
uv run kin join "$INVITE"
uv run kin contribute claude-code-patterns /tmp/test-survival.md \
  --name "survival-test" --tags smoke

# Force a redeploy of kindred-backend (Railway UI or `railway redeploy`)

# Verify the body survives
uv run kin ask claude-code-patterns "survival"
```

If the body comes back post-redeploy, the migration is done.

### Scale-out: MinIO on Railway

Only needed once total body storage pushes past what you want in Postgres
(rough threshold: 5-10 GB, at which point Postgres backup size and query
performance start to matter). The MinioObjectStore adapter already exists;
you add a 5th Railway service from image `minio/minio:latest` with a
Railway volume at `/data`.

Steps:

1. **New service** from Docker image `minio/minio:latest`. Start command
   `server /data --console-address ":9001"`. Expose internal port `9000`.
2. **Attach a volume** on the `minio` service at mount path `/data`. Size
   to taste; billed at $0.25/GB/month.
3. **MinIO credentials** — set `MINIO_ROOT_USER` and `MINIO_ROOT_PASSWORD`
   on the minio service (generate with
   `python3 -c "import secrets; print(secrets.token_urlsafe(48))"`).
4. **Point backend at MinIO** via four env vars on `kindred-backend`:

   ```
   KINDRED_OBJECT_STORE_ENDPOINT=http://minio.railway.internal:9000
   KINDRED_OBJECT_STORE_ACCESS_KEY=${{minio.MINIO_ROOT_USER}}
   KINDRED_OBJECT_STORE_SECRET_KEY=${{minio.MINIO_ROOT_PASSWORD}}
   KINDRED_OBJECT_STORE_BUCKET=kindred-artifacts
   ```

5. **Redeploy.** The MinioObjectStore adapter auto-creates the bucket on
   first write (`make_bucket` if `not bucket_exists`).

### Alternative: external S3-compatible (R2, S3, B2)

Same as MinIO, different endpoint. Cloudflare R2 is free up to 10 GB
storage + 10 GB egress/month — attractive if you want managed and don't
mind depending on a non-Railway service. Just point the four env vars at
R2's endpoint (e.g. `https://<account-id>.r2.cloudflarestorage.com`) with
the R2 access/secret you generate in their dashboard.

### Migrating between backends

Bodies are content-addressed (`content_id = sha256(body)`), so moving
data between backends is a row-by-row copy — no re-IDing, no metadata
changes. A migration script would iterate all `artifacts.content_id`
values, fetch from the old store, write to the new, and cut over by
env var. Not needed until storage actually moves.

## Deploy from scratch

### 1. Install prerequisites

```bash
brew install railway   # or curl -fsSL https://railway.com/install.sh | sh
railway login
```

### 2. Create project + Postgres

```bash
railway init --name kindred
railway link --project <project-id>
railway add --database postgres
```

Note: the CLI prints `> What do you need? Database` — that is a
**confirmation**, not a prompt. Running `railway add -d postgres`
a second time will create a **second** Postgres service. See lesson
(1) below.

### 3. Create the three app services (via GraphQL; CLI is interactive)

Railway CLI's `railway add -s <name>` is interactive and hard to drive
from scripts. Use the GraphQL API instead:

```bash
TOKEN=$(python3 -c "import json; print(json.load(open('$HOME/.railway/config.json'))['user']['token'])")
PROJECT_ID=<project-id>
ENV_ID=$(railway status --json | python3 -c "import json,sys; d=json.load(sys.stdin); print(d['environments']['edges'][0]['node']['id'])")

create_service() {
  local name=$1 root=$2
  local sid=$(curl -s -X POST https://backboard.railway.com/graphql/v2 \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    --data "{\"query\":\"mutation { serviceCreate(input: { projectId: \\\"$PROJECT_ID\\\", name: \\\"$name\\\" }) { id } }\"}" \
    | python3 -c "import json,sys; print(json.load(sys.stdin)['data']['serviceCreate']['id'])")
  curl -s -X POST https://backboard.railway.com/graphql/v2 \
    -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
    --data "{\"query\":\"mutation { serviceInstanceUpdate(serviceId: \\\"$sid\\\", environmentId: \\\"$ENV_ID\\\", input: { rootDirectory: \\\"$root\\\" }) }\"}"
  echo "created $name ($sid) root=$root"
}

create_service kindred-backend /backend
create_service kindred-web     /web
create_service kindredformat   /kindredformat
```

### 4. Set env vars (see tables above)

Via `railway variables --set K=V` (CLI) or `variableUpsert` mutation.

### 5. Run migrations, deploy

```bash
# Run once from repo root — uploads the full tree; services pick their rootDir
railway service kindred-backend && railway up --detach
railway service kindred-web     && railway up --detach
railway service kindredformat   && railway up --detach
```

Each Dockerfile runs its own `alembic upgrade head` (backend) or `npm
run build` (web / kindredformat) inside the container. There's no
separate migration step.

### 6. Expose public domains

```bash
railway service kindred-backend && railway domain
railway service kindred-web     && railway domain
railway service kindredformat   && railway domain
```

### 7. Seed grimoires and smoke-test

```bash
export KINDRED_BACKEND_URL=https://<backend-domain>
export KINDRED_SEED_KEYFILE=/tmp/kindred-prod-seed.key
cd cli && uv run python ../scripts/seed_grimoires.py
```

Once the seed key is generated, save it — it's how you mint future
invites for kindreds you own.

---

## Seven failure modes we hit on first deploy

If you repeat this deploy on a fresh account, you will hit some of
these. They're all worth knowing.

### 1. `railway add -d postgres` runs successfully but looks like a prompt

The output `> What do you need? Database` is the TUI re-rendering the
auto-selected option. The command completes (exit 0) and creates the
service. If you re-run it to "get past the prompt," you create another
Postgres. We ended up with five before noticing. Always verify with
`railway status --json | grep Postgres`.

### 2. Empty services default to Railpack, not Docker

`railway add -s <name>` creates an empty service whose builder is
`RAILPACK`. Even a committed `railway.json` with `builder: DOCKERFILE`
is ignored until you explicitly set `RAILWAY_DOCKERFILE_PATH` as an
environment variable on the service. Do this immediately after creating
the service.

### 3. Monorepo context mismatch

When `railway up` runs from the repo root, the whole repo is uploaded.
Your Dockerfile's `COPY pyproject.toml ./` then fails because the path
is `backend/pyproject.toml`. Two options:

- Run `railway up` from the subdirectory (upload scoped to that dir) and
  set `RAILWAY_DOCKERFILE_PATH=Dockerfile`.
- Run `railway up` from the repo root and **set the service's
  `rootDirectory` via the `serviceInstanceUpdate` mutation** to scope
  Docker's build context to the subdirectory. This is what we do above.

### 4. `startCommand` in `railway.json` does NOT run under a shell

`${PORT:-8000}` is passed literally to uvicorn as the port argument, not
expanded. Symptom: uvicorn logs `Invalid value for '--port'` or simply
never binds. Fix: leave `startCommand` out of `railway.json` and rely on
the Dockerfile's `CMD sh -c "..."`, which **does** expand variables.

### 5. `uv run` at container startup is slow and pulls dev deps

`CMD uv run uvicorn …` triggers `uv sync` on each cold start, which
downloads the full lockfile including `ruff`, `pytest`, `aiosqlite`, etc.
The container takes ~40 seconds to become healthy and then gets killed
by the Railway healthcheck. Fix: `RUN uv sync --frozen --no-dev` at
build time, then `ENV PATH="/app/.venv/bin:$PATH"` and call `alembic`
and `uvicorn` directly in CMD.

### 6. Railway security scan blocks Next.js < 15.0.7

Railway's build pipeline runs Trivy or similar and fails the build when
Next.js 15.0.0 is pinned (CVE-2025-66478 CRITICAL, CVE-2025-55184 HIGH,
etc.). Fix: `npm install next@^15.0.7 --save` before deploying.

### 7. Object store guard gated on `env=dev`

`InMemoryObjectStore` was originally only selected when
`KINDRED_ENV == "dev"`. In production the backend fell through to
`MinioObjectStore` pointing at `http://localhost:80` and returned 500 on
artifact upload. Fix (now in `api/deps.py`): accept `endpoint=memory` or
endpoint ending in `:0` regardless of env, and document the "data lost
on redeploy" caveat above.

## Volume cleanup

Deleting a Postgres service via the dashboard or `serviceDelete`
mutation leaves the underlying **volume** in place by default (data
safety). If you accidentally spawned duplicate Postgres instances, clean
up their volumes separately:

```graphql
query {
  project(id: "<project-id>") {
    volumes { edges { node { id name volumeInstances { edges { node { serviceId } } } } } }
  }
}
```

Volumes with `serviceId: null` are orphaned and can be deleted via
`mutation { volumeDelete(volumeId: "...") }`. Always dump any data you
care about first.

## Post-launch follow-ups

1. ~~**Switch to S3/R2 for artifact bodies.**~~ Addressed — `PostgresObjectStore` lands in migration `0008_artifact_bodies.py`. Flip `KINDRED_OBJECT_STORE_ENDPOINT=postgres` on the backend to survive redeploys with zero extra infra. See "Storage" section above.
2. **Real GitHub OAuth App.** The placeholders in `GITHUB_ID`/`GITHUB_SECRET` block Web UI sign-in.
3. **Custom domain.** `railway domain --custom kindred.sh` once DNS points at Railway.
4. **Publish `kindred-client` to PyPI.** Current invite flow uses `pip install ./cli`.
5. **Rotate the admin API token** used during initial setup if it was exposed during iteration.
6. **Schedule PITR drills.** Railway Postgres has automatic backups; verify restore works.

---

## Path B: Workers + Neon

`backend-workers/` (Hono on Cloudflare Workers) deployed against
[Neon](https://neon.tech) serverless Postgres, with `web/` deployed via
OpenNext to the same Cloudflare account. Everything below is verified against
a live Neon database; `wrangler deploy` and the OpenNext `cf:deploy` step
were not executed live in this pass (no Cloudflare account in scope here) —
their command syntax was confirmed via `--help` and `cf:build` was run
successfully end to end.

### 1. Create the Neon project

Simplest path: [console.neon.tech](https://console.neon.tech) → "New
Project" → pick a region → copy the connection string it gives you (format:
`postgresql://user:pass@host/db?sslmode=require`). Free tier is enough to
run everything in this doc.

Prefer the CLI? `neonctl` (via `npx neonctl`) has a `projects create`
command (`npx neonctl projects create --name kindred --api-key
$NEON_API_KEY`) — needs a Neon API key from the console first.

### 2. Build the schema — Alembic, once

Alembic (`backend/`) is the **only** schema owner, on both paths.
`backend-workers` never creates or alters a table.

```bash
cd backend
KINDRED_DATABASE_URL="<neon-connection-string>" \
KINDRED_OBJECT_STORE_ENDPOINT=postgres \
KINDRED_FACILITATOR_SIGNING_KEY_HEX="$(python3 -c 'import secrets;print(secrets.token_hex(32))')" \
uv run alembic upgrade head
```

Save the `KINDRED_FACILITATOR_SIGNING_KEY_HEX` value you generated — the
same 64-hex value has to be set on whichever backend(s) you deploy, so a
signature minted by one verifies under the other. `alembic upgrade head` is
idempotent: re-running it against a DB that's already current (`alembic
current` reports the same revision as `alembic heads`) is a safe no-op, so
this is also how you apply a future schema change to an existing Neon DB.

### 3. Configure `backend-workers` secrets and deploy

```bash
cd backend-workers
npx wrangler secret put DATABASE_URL                  # same Neon connection string as step 2
npx wrangler secret put FACILITATOR_SIGNING_KEY_HEX   # same value generated in step 2
npx wrangler deploy
```

`backend-workers/` is lexical-only retrieval — there is no
`EMBEDDING_PROVIDER` or `OPENAI_API_KEY` var/secret to set here; it doesn't
read either. Cosine-embedding retrieval is an opt-in feature on the Python
backend only (`KINDRED_EMBEDDING_PROVIDER=openai` on `kindred-backend`, see
the Path A env-var table above) — it was never wired up on the Workers side.
The three `RATE_LIMIT_*_PER_*` vars need no secret — they're plain `[vars]`
in `backend-workers/wrangler.toml`.

### 4. Deploy the web UI via OpenNext

```bash
cd web
npm run cf:build      # opennextjs-cloudflare build — produces .open-next/
npm run cf:deploy     # opennextjs-cloudflare deploy
```

Before deploying, point `web/wrangler.toml`'s `[vars] KINDRED_BACKEND_URL` at
whichever backend you want the UI to call — the Workers backend's
`*.workers.dev` URL, or the FastAPI URL from Path A. Either works; same DB
either way. The existing `next start` path (`npm run build && npm start`,
what Path A's Railway `kindred-web` service runs) is untouched by any of
this — OpenNext is an additional build target, not a replacement.

### Verifying both backends actually share the DB

```bash
cd contract-tests
BACKENDS=<fastapi-url>,<workers-url> WORKERS_BASE_URL=<workers-url> npx vitest run
```

This runs the full HTTP contract against both URLs, plus an explicit
cross-backend interop suite (publish through one, read through the other;
bless through one, see the tier flip through the other; `/ask` through one
retrieves what was published through the other) — the concrete proof that
this is one database, not two backends that merely behave alike. See
[`../contract-tests/README.md`](../contract-tests/README.md).

---

## Known operational caveats

Two things worth knowing before either deploy path is load-bearing:

1. **Neon free-tier autosuspend.** Neon suspends compute after a period of
   inactivity on the free tier. The first request after a suspend (a slow
   `/healthz`, or the first `kin ask` after a quiet period) pays a cold-start
   while Neon resumes compute before the query runs — this is expected
   behavior, not a bug, and disappears once the DB has been hit once. If
   consistent low latency matters more than free-tier cost, Neon's paid
   tiers disable autosuspend.
2. **Every business rule is written twice.** `backend-workers/` hand-ports
   each rule in `backend/src/kindred/facilitator/` and `services/` into its
   own TypeScript module — there is no shared library between the two
   languages, so a fix applied to one backend and not the other is a silent
   drift bug, not a compile error. `contract-tests/` is what makes running
   two implementations safe: it is the drift guard, not optional tooling. A
   PR that changes business logic in either backend should add or update a
   contract-test assertion in the same PR — see
   [`../contract-tests/README.md`](../contract-tests/README.md) and
   [`../backend-workers/README.md`](../backend-workers/README.md).
