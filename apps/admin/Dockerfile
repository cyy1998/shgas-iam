# Build context: monorepo root

ARG NODE_IMAGE=docker.xuanyuan.run/node:24.22.3-alpine
ARG NGINX_IMAGE=docker.xuanyuan.run/nginx:1.31.9-alpine
ARG ASSET_BASE_IMAGE=scratch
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
    PNPM_CONFIG_CACHE_DIR=/pnpm/cache pnpm fetch --config.ignore-scripts=true --registry="${NPM_REGISTRY}"

FROM ${BUILD_BASE} AS builder
WORKDIR /app
ENV HUSKY=0
COPY package.json ./
COPY .husky/install.mjs ./.husky/install.mjs
COPY packages/contracts-core/ ./packages/contracts-core/
COPY packages/contracts-directory/ ./packages/contracts-directory/
COPY apps/admin/ ./apps/admin/
RUN pnpm install --offline --frozen-lockfile --filter @iam/admin...

ARG IAM_ADMIN_WEB_API_PREFIX=/api/iam
ARG IAM_ADMIN_WEB_APP_TITLE
ARG IAM_ADMIN_WEB_BRAND_NAME
ARG IAM_ADMIN_WEB_SSO_AUTHORIZE_URL
ARG IAM_ADMIN_WEB_SSO_LOGOUT_URL
ARG IAM_ADMIN_WEB_PORTAL_USER_INFO_URL
ARG IAM_ADMIN_WEB_CLIENT_CODE
ENV IAM_ADMIN_WEB_API_PREFIX=$IAM_ADMIN_WEB_API_PREFIX
ENV IAM_ADMIN_WEB_APP_TITLE=$IAM_ADMIN_WEB_APP_TITLE
ENV IAM_ADMIN_WEB_BRAND_NAME=$IAM_ADMIN_WEB_BRAND_NAME
ENV IAM_ADMIN_WEB_SSO_AUTHORIZE_URL=$IAM_ADMIN_WEB_SSO_AUTHORIZE_URL
ENV IAM_ADMIN_WEB_SSO_LOGOUT_URL=$IAM_ADMIN_WEB_SSO_LOGOUT_URL
ENV IAM_ADMIN_WEB_PORTAL_USER_INFO_URL=$IAM_ADMIN_WEB_PORTAL_USER_INFO_URL
ENV IAM_ADMIN_WEB_CLIENT_CODE=$IAM_ADMIN_WEB_CLIENT_CODE
# pnpm 12.21 reports a hoistPattern mismatch when checking this partial workspace.
RUN pnpm --config.verify-deps-before-run=false --filter @iam/admin run build

FROM ${ASSET_BASE_IMAGE} AS asset
ARG ASSET_NAME=iam-admin
ARG ASSET_VERSION=dev
ENV ASSET_NAME=${ASSET_NAME}
ENV ASSET_VERSION=${ASSET_VERSION}
COPY --from=builder --chown=1000:1000 /app/apps/admin/dist/ /dist/

FROM ${NGINX_IMAGE} AS runner
COPY apps/admin/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/admin/dist/ /usr/share/nginx/html/iam-admin/
EXPOSE 80
