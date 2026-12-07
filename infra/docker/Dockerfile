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
# No configuration is baked in: DATABASE_URL and REDIS_URL come from the
# environment at run time.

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

FROM build AS build-web
ENV NEXT_OUTPUT=standalone
RUN pnpm --filter @syncspace/web build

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
COPY --from=build-web --chown=node:node /repo/apps/web/.next/standalone ./
COPY --from=build-web --chown=node:node /repo/apps/web/.next/static ./apps/web/.next/static
COPY --from=build-web --chown=node:node /repo/apps/web/public ./apps/web/public
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=3s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/api/health/live').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "apps/web/server.js"]

# ---- realtime -------------------------------------------------------------
FROM runtime AS realtime
ENV BIND_HOST=0.0.0.0 \
    REALTIME_PORT=4001
COPY --from=build-services --chown=node:node /out/realtime ./
EXPOSE 4001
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
