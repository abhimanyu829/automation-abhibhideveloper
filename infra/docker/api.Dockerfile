# syntax=docker/dockerfile:1.7
#
# SaaS API image (NestJS modular monolith).
#
# Security posture:
#  - multi-stage: the compiler, test tooling, and the pnpm store never reach the
#    runtime layer,
#  - no `.env` file is copied; every value is supplied by the platform at run
#    time from the approved secret store,
#  - the process runs as the unprivileged `node` user (uid 1000),
#  - only production dependencies are installed in the runtime layer.
#
# Build:  docker build -f infra/docker/api.Dockerfile -t saas-api:<sha> .
# Run:    see docs/operations/staging-deployment.md

ARG NODE_IMAGE=node:24.22.0-alpine3.23

# ── Stage 1: pnpm toolchain with the workspace manifests only ────────────────
FROM ${NODE_IMAGE} AS toolchain
ENV PNPM_HOME=/pnpm \
    PATH=/pnpm:$PATH \
    CI=true \
    NPM_CONFIG_UPDATE_NOTIFIER=false
RUN corepack enable && corepack prepare pnpm@11.7.0 --activate
WORKDIR /app
COPY .npmrc pnpm-workspace.yaml package.json pnpm-lock.yaml ./
COPY apps/api/package.json apps/api/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/config/package.json packages/config/package.json

# ── Stage 2: compile the API and its workspace dependency ────────────────────
FROM toolchain AS build
RUN --mount=type=cache,id=pnpm-api,target=/pnpm/store \
    pnpm install --frozen-lockfile
COPY tsconfig.base.json ./
COPY packages/contracts packages/contracts
COPY packages/config packages/config
COPY apps/api/tsconfig.json apps/api/tsconfig.build.json apps/api/
COPY apps/api/migrations apps/api/migrations
COPY apps/api/src apps/api/src
RUN pnpm --filter @saas/contracts build \
 && pnpm --filter @saas/api build

# ── Stage 3: production dependency tree only ────────────────────────────────
FROM toolchain AS prod-deps
RUN --mount=type=cache,id=pnpm-api,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

# ── Stage 4: runtime ────────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
ENV NODE_ENV=production \
    NODE_OPTIONS=--enable-source-maps=false
WORKDIR /app

# Dependency trees (pnpm keeps per-workspace-package node_modules as symlinks
# into /app/node_modules/.pnpm, so both levels must be copied).
COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/apps/api/node_modules ./apps/api/node_modules
COPY --from=prod-deps --chown=node:node /app/packages/contracts/node_modules ./packages/contracts/node_modules

# Compiled output and the migration files the release step runs.
COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/apps/api/package.json ./apps/api/package.json
COPY --from=build --chown=node:node /app/apps/api/dist ./apps/api/dist
COPY --from=build --chown=node:node /app/apps/api/migrations ./apps/api/migrations
COPY --from=build --chown=node:node /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build --chown=node:node /app/packages/contracts/dist ./packages/contracts/dist

USER node
EXPOSE 3001

# Liveness only: readiness is probed by the platform so a slow database never
# triggers a container restart loop.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.API_PORT||3001)+'/api/v1/health/live').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/api/dist/main.js"]
