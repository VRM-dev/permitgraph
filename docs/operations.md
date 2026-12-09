# Operations

How to run PermitGraph from the container images: what the images contain,
how to configure and start them, how migrations and the demo data are
applied, and what to watch. PermitGraph is still in development: it has **no
sign-in** (see [Security](#security)), so run it only on a trusted machine or
network.

## Images

The root `Dockerfile` builds both services from one workspace install; pick
one with `--target`:

| Target | Image (Compose) | Contents | Port | Command |
|---|---|---|---|---|
| `api` | `permitgraph-api:local` | Compiled API (`dist/`), its production dependencies (incl. the evaluator's `dist` and the Prisma CLI + generated client), `prisma/` schema and migrations | 3001 | `node dist/server.js` |
| `web` | `permitgraph-web:local` | Next.js standalone server (`apps/web/server.js`) + static assets | 3000 | `node apps/web/server.js` |

Both are based on `node:22-bookworm-slim` and run as the unprivileged `node`
user; the application files belong to root, so the process can't change
them. The API image adds OpenSSL, which Prisma's query engine needs. Both
images have a `HEALTHCHECK` that calls `GET /health` with Node's `fetch`.

```sh
docker build --target api -t permitgraph-api .
docker build --target web -t permitgraph-web .
```

No lockfile is committed yet, so the build resolves dependencies from the
`package.json` ranges; two builds on different days can pick up different
patch releases.

## Configuration

| Variable | Service | Default | Meaning |
|---|---|---|---|
| `DATABASE_URL` | api, migrate | — (required) | PostgreSQL connection string; the API exits at start without it |
| `PORT` | api | `3001` | Listening port |
| `HOST` | api | `0.0.0.0` in the image (`127.0.0.1` outside it) | Listening address |
| `PERMITGRAPH_API_URL` | web | `http://127.0.0.1:3001` | Base URL of the API, read on the server at request time |
| `PERMITGRAPH_USER` | web | `u-vera` | User id the web UI sends as `x-permitgraph-user` |
| `PORT` / `HOSTNAME` | web | `3000` / `0.0.0.0` | Listening port and address |

Compose also reads `POSTGRES_USER`, `POSTGRES_PASSWORD`, `POSTGRES_DB`,
`POSTGRES_PORT`, `API_PORT`, `WEB_PORT` and `PERMITGRAPH_SEED_DEMO` from the
root `.env` (see `.env.example`). The values in `.env.example` are for local
use only; set your own database password anywhere else.

## Start with Compose

```sh
pnpm app:up     # docker compose --profile app up -d --build --wait api web
pnpm app:down   # docker compose --profile app down
```

The `app` profile starts, in order:

1. `postgres` — PostgreSQL 16, healthy once `pg_isready` answers;
2. `migrate` — the API image running `prisma migrate deploy`, then (when
   `PERMITGRAPH_SEED_DEMO=1`, the Compose default) `node dist/seed-db.js`,
   and exits;
3. `api` — starts only after `migrate` exited successfully;
4. `web` — starts once the API is healthy.

The API is then on <http://127.0.0.1:3001> and the UI on
<http://127.0.0.1:3000>. Published ports bind to `127.0.0.1` only. Volumes
survive `pnpm app:down`; `docker compose --profile app down -v` also deletes
the database.

## Migrations

Migrations live in `apps/api/prisma/migrations` and are applied with
`prisma migrate deploy`, which only runs migrations not yet recorded in
`_prisma_migrations` and never generates or resets anything. Running it
again is a no-op. Outside Compose:

```sh
docker run --rm -e DATABASE_URL=… permitgraph-api node_modules/.bin/prisma migrate deploy
```

Run migrations before starting a new API version (Compose does this on every
`up`). The migrations so far only add tables, columns and triggers.
Snapshots are immutable: a trigger rejects any `UPDATE` on `snapshots`, and no
migration rewrites stored graphs.

## Demo data

`node dist/seed-db.js` upserts four synthetic users (`u-olivia`, `u-eddie`,
`u-vera`, `u-oscar`) and creates the `acme` and `globex` workspaces with one
baseline snapshot each, only if they don't exist yet. A second run prints
`0 new workspaces, 0 new snapshots`. Set `PERMITGRAPH_SEED_DEMO=0` to skip it.
All seeded data is fictional.

## Health and logs

| Check | Answers | Notes |
|---|---|---|
| API `GET /health` | `{"status":"ok"}` | No authentication; does not query the database |
| Web `GET /health` | `{"status":"ok"}`, `no-store` | Does not call the API, so a restarting API doesn't mark the UI unhealthy |

The API logs one JSON line per request (Fastify/pino: request id, method,
URL, status, response time) to stdout; read them with
`docker compose --profile app logs api`. Request bodies and snapshot contents
are not logged. On `SIGTERM` (`docker stop`) the API logs `shutting down`,
closes the HTTP server and disconnects from the database before exiting.

## Limits and sizing

| Limit | Value | On breach |
|---|---|---|
| Import / validate body | 8 MiB | `413 PAYLOAD_TOO_LARGE` with `limitBytes` |
| Nodes per kind | 10,000 | `400` |
| Memberships / grants | 50,000 / 100,000 | `400` |
| Groups on one membership chain | 32 | `422` `NESTING_TOO_DEEP` |
| Changes per dry run | 50 | `400` |

Every request that reads a graph loads the snapshot's normalized graph; the
API keeps recently used graphs in an in-process LRU cache, so memory grows
with the size of the snapshots in use. Measured times on synthetic graphs up
to these limits are in [evaluator/performance.md](evaluator/performance.md).
The dry-run endpoint has **no time budget**: a change that reaches a whole
department of the largest synthetic graph compares about 2 million decisions
and takes close to two minutes on one CPU, blocking that API process
meanwhile. Run more than one API container behind a proxy if several people
simulate large changes at once.

## Backups

All state is in PostgreSQL. Back it up with `pg_dump`, e.g.

```sh
docker compose exec postgres pg_dump -U permitgraph -Fc permitgraph > permitgraph.dump
```

and restore into an empty database with `pg_restore`, then run
`prisma migrate deploy` (a no-op if the dump is current). Snapshots never
change after import, so a dump is a complete record of what was analyzed.

## Security

- **No sign-in yet.** The API trusts the `x-permitgraph-user` header to say
  who is calling, and the web UI acts as one fixed user
  (`PERMITGRAPH_USER`). Anyone who can reach the API port can act as any
  user. Keep both ports on localhost or a private network; don't publish them.
- The web UI calls the API from the server; the API URL and user id never
  reach the browser.
- PermitGraph only reads snapshots that were imported into it. It never
  connects to or changes a source system.
- Use only synthetic or properly anonymized snapshots: snapshots are
  immutable and can't be deleted through the API.

## CI

The `containers` job in `.github/workflows/ci.yml` builds both images with
Compose, starts the `app` profile, checks both health endpoints, the seeded
workspaces and the UI's home page, re-runs `migrate` to confirm it changes
nothing, and prints the container logs if a step fails.
