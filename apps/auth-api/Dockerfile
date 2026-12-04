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
COPY packages/api-core/ ./packages/api-core/
COPY packages/assignment-resolution/ ./packages/assignment-resolution/
COPY packages/client-snapshot/ ./packages/client-snapshot/
COPY packages/contracts-auth/ ./packages/contracts-auth/
COPY packages/contracts-core/ ./packages/contracts-core/
COPY packages/contracts-directory/ ./packages/contracts-directory/
COPY packages/custom-sso/ ./packages/custom-sso/
COPY packages/db/ ./packages/db/
COPY packages/documents/ ./packages/documents/
COPY packages/domain/ ./packages/domain/
COPY packages/filter-engine/ ./packages/filter-engine/
COPY packages/jobs/ ./packages/jobs/
COPY packages/login-restriction/ ./packages/login-restriction/
COPY packages/oidc/ ./packages/oidc/
COPY packages/runtime/ ./packages/runtime/
COPY packages/session-kernel/ ./packages/session-kernel/
COPY packages/sms/ ./packages/sms/
COPY packages/subject-access/ ./packages/subject-access/
COPY packages/unit-of-work/ ./packages/unit-of-work/
COPY apps/auth-api/ ./apps/auth-api/
RUN pnpm install --offline --frozen-lockfile --filter @iam/auth-api... --prod \
    && pnpm --config.inject-workspace-packages=true --filter @iam/auth-api deploy --prod --offline /deploy/auth-api

FROM docker.xuanyuan.run/oven/bun:1.4.4-alpine AS runner
ENV NODE_ENV=production
WORKDIR /app
COPY --from=builder /deploy/auth-api ./
EXPOSE 30000
CMD ["bun", "run", "src/index.ts"]
