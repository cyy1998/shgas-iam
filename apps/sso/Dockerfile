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
COPY packages/contracts-auth/ ./packages/contracts-auth/
COPY packages/contracts-core/ ./packages/contracts-core/
COPY apps/sso/ ./apps/sso/
RUN pnpm install --offline --frozen-lockfile --filter @iam/sso...
RUN pnpm --filter @iam/sso... rebuild

ARG IAM_SSO_WEB_API_PREFIX=/api/iam
ARG IAM_SSO_WEB_APP_TITLE
ARG IAM_SSO_WEB_BRAND_NAME
ARG IAM_SSO_WEB_BRAND_SUBTITLE
ARG IAM_SSO_WEB_CLIENT_CODE
ARG IAM_SSO_WEB_SSO_AUTHORIZE_URL
ARG IAM_SSO_WEB_CAP_SITE_KEY
# An empty override lets the app derive /auth/captcha/cap/ from the API prefix and site key.
ARG IAM_SSO_WEB_CAP_ENDPOINT
ARG IAM_SSO_WEB_CAP_WASM_URL
ARG IAM_SSO_WEB_CAP_PAKO_URL
ARG IAM_SSO_WEB_CAP_TIMEOUT_MS
ARG IAM_SSO_WEB_LOGIN_CREDENTIAL_KID
ARG IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY
ARG IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON
ARG IAM_SSO_WEB_WELL_KNOWN_URL
ENV IAM_SSO_WEB_API_PREFIX=$IAM_SSO_WEB_API_PREFIX
ENV IAM_SSO_WEB_APP_TITLE=$IAM_SSO_WEB_APP_TITLE
ENV IAM_SSO_WEB_BRAND_NAME=$IAM_SSO_WEB_BRAND_NAME
ENV IAM_SSO_WEB_BRAND_SUBTITLE=$IAM_SSO_WEB_BRAND_SUBTITLE
ENV IAM_SSO_WEB_CLIENT_CODE=$IAM_SSO_WEB_CLIENT_CODE
ENV IAM_SSO_WEB_SSO_AUTHORIZE_URL=$IAM_SSO_WEB_SSO_AUTHORIZE_URL
ENV IAM_SSO_WEB_CAP_SITE_KEY=$IAM_SSO_WEB_CAP_SITE_KEY
ENV IAM_SSO_WEB_CAP_ENDPOINT=$IAM_SSO_WEB_CAP_ENDPOINT
ENV IAM_SSO_WEB_CAP_WASM_URL=$IAM_SSO_WEB_CAP_WASM_URL
ENV IAM_SSO_WEB_CAP_PAKO_URL=$IAM_SSO_WEB_CAP_PAKO_URL
ENV IAM_SSO_WEB_CAP_TIMEOUT_MS=$IAM_SSO_WEB_CAP_TIMEOUT_MS
ENV IAM_SSO_WEB_LOGIN_CREDENTIAL_KID=$IAM_SSO_WEB_LOGIN_CREDENTIAL_KID
ENV IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY=$IAM_SSO_WEB_LOGIN_CREDENTIAL_PUBLIC_KEY
ENV IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON=$IAM_SSO_WEB_UNSAFE_ENTRY_TIPS_JSON
ENV IAM_SSO_WEB_WELL_KNOWN_URL=$IAM_SSO_WEB_WELL_KNOWN_URL
# pnpm 12.21 reports a hoistPattern mismatch when checking this partial workspace.
RUN pnpm --config.verify-deps-before-run=false --filter @iam/sso run build

FROM ${ASSET_BASE_IMAGE} AS asset
ARG ASSET_NAME=iam-sso
ARG ASSET_VERSION=dev
ENV ASSET_NAME=${ASSET_NAME}
ENV ASSET_VERSION=${ASSET_VERSION}
COPY --from=builder --chown=1000:1000 /app/apps/sso/dist/ /dist/

FROM ${NGINX_IMAGE} AS runner
COPY apps/sso/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=builder /app/apps/sso/dist/ /usr/share/nginx/html/portal/
EXPOSE 80
