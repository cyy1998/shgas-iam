# Build context: monorepo root

ARG NODE_IMAGE=docker.xuanyuan.run/node:24.22.3-alpine
ARG BUN_IMAGE=docker.xuanyuan.run/oven/bun:1.4.5-alpine
ARG BUILD_BASE=deps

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
RUN corepack enable && corepack prepare pnpm@12.26.0 --activate && pnpm --version

WORKDIR /app
COPY .npmrc pnpm-workspace.yaml pnpm-lock.yaml ./
# Keep the package store in this layer for offline builds after a cache restore.
RUN --mount=type=cache,id=iam-pnpm-v12-cache,target=/pnpm/cache \
    PNPM_CONFIG_CACHE_DIR=/pnpm/cache pnpm fetch --prod --config.ignore-scripts=true --registry="${NPM_REGISTRY}"

FROM ${BUILD_BASE} AS builder
WORKDIR /app
ENV HUSKY=0
COPY package.json ./
COPY .husky/install.mjs ./.husky/install.mjs
COPY packages/contracts-core/ ./packages/contracts-core/
COPY apps/gateway/ ./apps/gateway/
RUN pnpm install --offline --frozen-lockfile --filter @iam/gateway-apisix... --prod \
    && pnpm --config.inject-workspace-packages=true --filter @iam/gateway-apisix deploy --prod --offline /deploy/gateway

FROM ${BUN_IMAGE} AS runner
ENV NODE_ENV=production
WORKDIR /opt/shgas-iam
COPY --from=builder /deploy/gateway/ ./
COPY docker/entrypoint/entrypoint.mjs docker/entrypoint/secrets.mjs ./
EXPOSE 30004
USER 1000:1000
ENTRYPOINT ["bun", "--no-env-file", "/opt/shgas-iam/entrypoint.mjs", "gateway"]
