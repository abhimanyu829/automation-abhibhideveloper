# syntax=docker/dockerfile:1.7
#
# SaaS web image (Next.js App Router).
#
# `NEXT_PUBLIC_*` values are compiled into the browser bundle, so they are build
# arguments here — never secrets, and never read from a `.env` file inside the
# image. The runtime layer contains the compiled app and production dependencies
# only, and runs as the unprivileged `node` user.
#
# Build:
#   docker build -f infra/docker/web.Dockerfile \
#     --build-arg NEXT_PUBLIC_API_BASE_URL=https://api.example.com \
#     -t saas-web:<sha> .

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
COPY apps/web/package.json apps/web/package.json
COPY apps/api/package.json apps/api/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY packages/config/package.json packages/config/package.json

# ── Stage 2: build the browser bundle ──────────────────────────────────────
FROM toolchain AS build
ARG NEXT_PUBLIC_API_BASE_URL
ARG NEXT_PUBLIC_APP_ENV=production
ARG NEXT_PUBLIC_API_TIMEOUT_MS=8000
ENV NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL} \
    NEXT_PUBLIC_APP_ENV=${NEXT_PUBLIC_APP_ENV} \
    NEXT_PUBLIC_API_TIMEOUT_MS=${NEXT_PUBLIC_API_TIMEOUT_MS} \
    NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1
RUN --mount=type=cache,id=pnpm-web,target=/pnpm/store \
    pnpm install --frozen-lockfile
COPY packages/contracts packages/contracts
COPY packages/config packages/config
COPY apps/web apps/web
RUN pnpm --filter @saas/contracts build \
 && pnpm --filter @saas/web build

# ── Stage 3: production dependency tree only ───────────────────────────────
# The runtime layer must contain production dependencies, never the build
# toolchain. Installing here (not copying the build stage's node_modules) keeps
# vitest, TypeScript, and the Tailwind/PostCSS tooling out of the shipped image.
FROM toolchain AS prod-deps
RUN --mount=type=cache,id=pnpm-web,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod

# ── Stage 4: runtime ───────────────────────────────────────────────────────
FROM ${NODE_IMAGE} AS runtime
# Server components read NEXT_PUBLIC_API_BASE_URL at request time and refuse to render in
# production without it, so the same public (non-secret) build argument must also be present in
# the runtime environment. It can still be overridden with `docker run -e`.
ARG NEXT_PUBLIC_API_BASE_URL
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_PUBLIC_API_BASE_URL=${NEXT_PUBLIC_API_BASE_URL} \
    PORT=3000
WORKDIR /app

COPY --from=prod-deps --chown=node:node /app/node_modules ./node_modules
COPY --from=prod-deps --chown=node:node /app/apps/web/node_modules ./apps/web/node_modules
COPY --from=prod-deps --chown=node:node /app/packages/contracts/node_modules ./packages/contracts/node_modules

COPY --from=build --chown=node:node /app/package.json ./package.json
COPY --from=build --chown=node:node /app/apps/web/package.json ./apps/web/package.json
COPY --from=build --chown=node:node /app/apps/web/next.config.ts ./apps/web/next.config.ts
# next.config.ts imports ./lib/embed-sdk (no further local imports); without it `next start` fails.
COPY --from=build --chown=node:node /app/apps/web/lib/embed-sdk.ts ./apps/web/lib/embed-sdk.ts
COPY --from=build --chown=node:node /app/apps/web/.next ./apps/web/.next
COPY --from=build --chown=node:node /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build --chown=node:node /app/packages/contracts/dist ./packages/contracts/dist

USER node
EXPOSE 3000

# pnpm uses an isolated layout: `next` is linked into the workspace package's own
# node_modules, not hoisted to /app/node_modules. Starting Next from the app
# directory is therefore the only path that resolves, and it also keeps the
# `.next` output and next.config.ts in their expected locations.
WORKDIR /app/apps/web

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "node_modules/next/dist/bin/next", "start", "--port", "3000", "--hostname", "0.0.0.0"]
