# Build context: monorepo root

FROM docker.xuanyuan.run/node:24.22.3-alpine AS deps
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
ENV HUSKY=0
COPY package.json ./
COPY .husky/install.mjs ./.husky/install.mjs
COPY packages/ ./packages/
COPY apps/integration-api/ ./apps/integration-api/
RUN pnpm install --offline --frozen-lockfile --filter @iam/integration-api... --prod \
    && pnpm --config.inject-workspace-packages=true --filter @iam/integration-api deploy --prod --offline /deploy/integration-api

FROM docker.xuanyuan.run/oven/bun:1.4.4-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /deploy/integration-api ./
EXPOSE 30005
CMD ["bun", "run", "src/index.ts"]
