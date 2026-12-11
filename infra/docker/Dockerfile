# syntax=docker/dockerfile:1
#
# One multi-stage Dockerfile, three runtime targets:
#
#   docker build -f infra/docker/Dockerfile --target web      -t syncspace-web .
#   docker build -f infra/docker/Dockerfile --target realtime -t syncspace-realtime .
#   docker build -f infra/docker/Dockerfile --target worker   -t syncspace-worker .
#
# The build context is the repository root. Runtime images contain production
# dependencies and built output only, and run as the unprivileged `node` user.
# No configuration is baked in: DATABASE_URL, REDIS_URL, APP_ORIGIN and
# AUTH_SECRET come from the environment at run time.

ARG NODE_IMAGE=node:24.22.3-slim

# ---- toolchain ------------------------------------------------------------
FROM ${NODE_IMAGE} AS base
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    NEXT_TELEMETRY_DISABLED=1 \
    CI=1
RUN corepack enable
WORKDIR /repo

# ---- dependencies and build -----------------------------------------------
FROM base AS build
# Fetch into the store from the lockfile alone, so this layer is reused until
# the lockfile changes.
COPY pnpm-lock.yaml pnpm-workspace.yaml package.json ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm fetch
COPY . .
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store pnpm install --frozen-lockfile --offline
RUN pnpm build:packages

# The web app runs behind its own Node server (apps/web/server), so the image
# holds a production deploy of the package plus the Next.js build output,
# instead of Next's standalone server.
FROM build AS build-web
RUN pnpm --filter @syncspace/web build
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @syncspace/web deploy --prod --legacy /out/web && \
    rm -rf /out/web/.next /out/web/server && \
    cp -r apps/web/.next /out/web/.next && \
    rm -rf /out/web/.next/cache && \
    cp -r apps/web/server /out/web/server && \
    cp apps/web/next.config.ts /out/web/next.config.ts
# Turbopack reaches external server packages (pg, pino, ioredis) through
# hashed aliases in .next/node_modules, linked relative to the repository's
# pnpm store. Re-point them at the deployed store; fail if one is missing.
RUN if [ -d /out/web/.next/node_modules ]; then \
      cd /out/web/.next/node_modules && \
      for link in *; do \
        target="$(readlink "$link")"; \
        ln -sfn "../../node_modules/.pnpm/${target#*node_modules/.pnpm/}" "$link"; \
        test -e "$link" || { echo "unresolved external module: $link -> $target"; exit 1; }; \
      done; \
    fi

FROM build AS build-services
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm --filter @syncspace/realtime deploy --prod --legacy /out/realtime && \
    pnpm --filter @syncspace/worker deploy --prod --legacy /out/worker

# ---- runtime base ---------------------------------------------------------
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
WORKDIR /app
USER node

# ---- web ------------------------------------------------------------------
FROM runtime AS web
ENV HOSTNAME=0.0.0.0 \
    PORT=3000
COPY --from=build-web --chown=node:node /out/web ./
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "server/main.ts"]

# ---- realtime -------------------------------------------------------------
FROM runtime AS realtime
# 4000: the public WebSocket gateway (/ws). 4001: health and metrics, private.
ENV BIND_HOST=0.0.0.0 \
    REALTIME_PORT=4001 \
    REALTIME_PUBLIC_PORT=4000
COPY --from=build-services --chown=node:node /out/realtime ./
EXPOSE 4000 4001
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4001/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]

# ---- worker ---------------------------------------------------------------
FROM runtime AS worker
ENV BIND_HOST=0.0.0.0 \
    WORKER_PORT=4002
COPY --from=build-services --chown=node:node /out/worker ./
EXPOSE 4002
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:4002/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/index.js"]
