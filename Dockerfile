# syntax=docker/dockerfile:1.7
#
# One build for both services; pick the image with --target:
#   docker build --target api -t permitgraph-api .
#   docker build --target web -t permitgraph-web .
# `compose.yaml` does this under the `app` profile (`pnpm app:up`).
# docs/operations.md describes configuration, start order and upgrades.

ARG NODE_IMAGE=node:22-bookworm-slim

FROM ${NODE_IMAGE} AS base
# Prisma's query engine links against OpenSSL, which the slim image leaves out.
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssl ca-certificates \
 && rm -rf /var/lib/apt/lists/*
ENV npm_config_store_dir=/pnpm/store \
    NEXT_TELEMETRY_DISABLED=1
# pnpm from npm rather than corepack: older corepack releases fail on npm's
# rotated registry signing keys. Keep the version in step with "packageManager".
RUN npm install -g pnpm@9.12.0 && npm cache clean --force
WORKDIR /repo

# ---------------------------------------------------------------------------
# Build: install the workspace, compile the evaluator, API and web app, then
# copy the API with only its production dependencies into /out/api.
FROM base AS build
COPY . .
# No lockfile is committed yet, so dependencies resolve from package.json ranges.
RUN --mount=type=cache,id=permitgraph-pnpm,target=/pnpm/store \
    pnpm install --no-frozen-lockfile
RUN pnpm --filter @permitgraph/evaluator build \
 && pnpm --filter @permitgraph/api build \
 && PERMITGRAPH_WEB_STANDALONE=1 pnpm --filter @permitgraph/web build
RUN --mount=type=cache,id=permitgraph-pnpm,target=/pnpm/store \
    pnpm --filter @permitgraph/api deploy --prod /out/api \
 && cd /out/api \
 && node_modules/.bin/prisma generate \
 && rm -rf src test

# ---------------------------------------------------------------------------
FROM base AS runtime
ENV NODE_ENV=production
WORKDIR /app

# API. Needs DATABASE_URL. The same image applies migrations
# (`node_modules/.bin/prisma migrate deploy`) and loads the synthetic demo
# data (`node dist/seed-db.js`); see the `migrate` service in compose.yaml.
FROM runtime AS api
COPY --from=build --chown=root:root /out/api /app
ENV PORT=3001 \
    HOST=0.0.0.0
USER node
EXPOSE 3001
HEALTHCHECK --interval=10s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/server.js"]

# Web UI: Next.js standalone server. Pages are rendered on the server, so
# PERMITGRAPH_API_URL is read at request time and never reaches the browser.
FROM ${NODE_IMAGE} AS web
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
WORKDIR /app
COPY --from=build --chown=root:root /repo/apps/web/.next/standalone /app
COPY --from=build --chown=root:root /repo/apps/web/.next/static /app/apps/web/.next/static
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]
