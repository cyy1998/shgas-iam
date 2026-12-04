# Build context: monorepo root

ARG NODE_IMAGE=docker.xuanyuan.run/node:24.22.3-alpine
ARG BUN_IMAGE=docker.xuanyuan.run/oven/bun:1.4.4-alpine
FROM ${BUN_IMAGE} AS bun
FROM ${NODE_IMAGE} AS deps
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
ARG HTTP_PROXY
ARG HTTPS_PROXY
ARG NO_PROXY
ARG http_proxy
ARG https_proxy
ARG no_proxy
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV NODE_USE_ENV_PROXY=1
ARG NPM_REGISTRY="https://registry.npmmirror.com"
ENV COREPACK_NPM_REGISTRY="${NPM_REGISTRY}"
ENV NPM_CONFIG_REGISTRY="${NPM_REGISTRY}"
ENV npm_config_registry="${NPM_REGISTRY}"
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate && pnpm --version

WORKDIR /app
COPY .npmrc pnpm-workspace.yaml pnpm-lock.yaml ./
# Keep the package store in this layer for offline builds after a cache restore.
RUN --mount=type=cache,id=iam-pnpm-v12-cache,target=/pnpm/cache \
    PNPM_CONFIG_CACHE_DIR=/pnpm/cache pnpm fetch --prod --config.ignore-scripts=true --registry="${NPM_REGISTRY}"

FROM deps AS builder
ENV NODE_ENV=production
ENV HUSKY=0
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
COPY package.json ./
COPY .husky/install.mjs ./.husky/install.mjs
COPY scripts/entrypoint-audit.ts scripts/workspace-graph.ts ./scripts/
COPY packages/contracts-core/ ./packages/contracts-core/
COPY packages/contracts-auth/ ./packages/contracts-auth/
COPY packages/contracts-directory/ ./packages/contracts-directory/
COPY apps/iam-backend/ ./apps/iam-backend/
RUN pnpm install --offline --frozen-lockfile --filter @iam/backend... --prod \
    && pnpm_config_verify_deps_before_run=false pnpm --filter @iam/backend run build \
    && pnpm --config.inject-workspace-packages=true --filter @iam/backend deploy --prod --offline /deploy/backend

FROM ${BUN_IMAGE} AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /app/apps/iam-backend/dist ./dist/
COPY --from=builder /deploy/backend/node_modules ./node_modules/
ENTRYPOINT ["bun", "--no-env-file", "run"]
CMD ["dist/ops/index.js", "--help"]
