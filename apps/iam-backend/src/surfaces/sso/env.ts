import {
  backendEnvFields,
  booleanString,
  httpOriginString,
  intString,
  namespaceString,
  nonEmptyString,
  optionalBooleanString,
  optionalHostnameString,
  optionalNonEmptyString,
  parseEnvSchema,
  portString,
  rootRelativePathString,
  validateActivePepperVersion,
} from "@backend/platform/runtime/env-schema";
import { z } from "zod";

const RawEnvSchema = z
  .object({
    IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: backendEnvFields.clientSsoSecretPeppers,
    IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: backendEnvFields.clientSsoSecretActiveKeyVersion,
    NODE_ENV: backendEnvFields.nodeEnv,
    IAM_SSO_API_DATABASE_URL: backendEnvFields.databaseUrl,
    IAM_SSO_API_DB_POOL_MAX: backendEnvFields.dbPoolMax,
    IAM_SSO_API_DB_IDLE_TIMEOUT_SECONDS: backendEnvFields.dbIdleTimeoutSeconds,
    IAM_SSO_API_DB_CONNECT_TIMEOUT_SECONDS: backendEnvFields.dbConnectTimeoutSeconds,
    IAM_SSO_API_DB_STATEMENT_TIMEOUT_MS: backendEnvFields.dbStatementTimeoutMs,
    IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS: intString({ default: 86400, min: 1 }),
    IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS: intString({ default: 900, min: 1, max: 315_360_000 }),
    IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS: intString({ default: 86_400, min: 1, max: 315_360_000 }),
    IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS: intString({ default: 5_000, min: 0, max: 60_000 }),
    IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
    IAM_SSO_API_AUTH_CODE_TTL_SECONDS: intString({ default: 300, min: 1 }),
    IAM_SSO_API_PORT: portString(30002),
    IAM_SSO_API_HTTP_DRAIN_TIMEOUT_MS: backendEnvFields.httpDrainTimeoutMs,
    IAM_SSO_API_HTTP_IDLE_TIMEOUT_SECONDS: backendEnvFields.httpIdleTimeoutSeconds,
    IAM_SSO_API_HTTP_MAX_REQUEST_BODY_BYTES: backendEnvFields.httpMaxRequestBodyBytes,
    IAM_SSO_API_HOSTNAME: optionalHostnameString(),
    IAM_SSO_API_REDIS_URL: backendEnvFields.redisUrl,
    IAM_SSO_API_SUBJECT_FACTS_CACHE_TTL_SECONDS: intString({ default: 30, min: 1 }),
    IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_MAX: intString({ default: 5, min: 1 }),
    IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_WINDOW_SECONDS: intString({ default: 60, min: 1 }),
    IAM_SSO_API_FAILURE_EFFECT_TIMEOUT_MS: intString({ default: 1_000, min: 1, max: 5_000 }),
    IAM_SSO_API_REDIS_COMMAND_TIMEOUT_MS: backendEnvFields.redisCommandTimeoutMs,
    IAM_SSO_API_REDIS_MAX_RETRIES_PER_REQUEST: backendEnvFields.redisMaxRetriesPerRequest,
    IAM_SSO_API_CLIENT_CACHE_TTL_SECONDS: backendEnvFields.clientCacheTtlSeconds,
    IAM_SSO_API_LOGIN_ENDPOINT: rootRelativePathString("/portal/login"),
    IAM_SSO_API_SSO_ORIGIN: httpOriginString(),
    IAM_SSO_API_COOKIE_SECURE: optionalBooleanString(),
    IAM_SSO_API_AUTHORIZATION_ENDPOINT: rootRelativePathString("/sso/authorize"),
    IAM_SSO_API_TOKEN_REFRESH_ENDPOINT: rootRelativePathString("/sso/token/refresh"),
    IAM_SSO_API_LOGOUT_ENDPOINT: rootRelativePathString("/sso/logout"),
    IAM_SSO_API_THIRDPARTY_OA_ENDPOINT: rootRelativePathString("/sso/thirdparty/oa"),
    IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
    IAM_SSO_API_LOG_LEVEL: backendEnvFields.logLevel,
    IAM_SSO_API_LOG_FORMAT: backendEnvFields.logFormat,
    IAM_SSO_API_LOG_EXTRA_REDACT_PATHS: backendEnvFields.logExtraRedactPaths,
    IAM_SSO_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
    IAM_SSO_API_OIDC_CURRENT_JWK_JSON: nonEmptyString(),
    IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: optionalNonEmptyString(),
    IAM_SSO_API_OIDC_NAMESPACE: namespaceString("iam:oidc"),
    IAM_SSO_API_OIDC_TRUST_PROXY: booleanString(true),
    IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS: intString({ default: 300, min: 1 }),
    IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
    IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS: intString({ default: 3600, min: 1 }),
    IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS: intString({ default: 900, min: 1, max: 315_360_000 }),
    IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS: intString({ default: 86_400, min: 1, max: 315_360_000 }),
    IAM_SSO_API_OIDC_LOGOUT_CONFIRMATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
    IAM_SSO_API_OIDC_COOKIE_SECURE: optionalBooleanString(),
  })
  .superRefine((raw, ctx) => {
    validateActivePepperVersion(
      raw.IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON,
      raw.IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION,
      ctx,
      "IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION",
    );
  });

export type Env = ReturnType<typeof parseSsoApiEnv>;

export function parseSsoApiEnv(source: NodeJS.ProcessEnv = process.env) {
  const raw = parseEnvSchema(RawEnvSchema, source, { label: "SSO API" });
  return {
    clientSsoSecretPeppers: {
      peppers: raw.IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON,
      activeKeyVersion: raw.IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION,
    },
    databaseUrl: raw.IAM_SSO_API_DATABASE_URL,
    dbPool: {
      max: raw.IAM_SSO_API_DB_POOL_MAX,
      idleTimeoutSeconds: raw.IAM_SSO_API_DB_IDLE_TIMEOUT_SECONDS,
      connectTimeoutSeconds: raw.IAM_SSO_API_DB_CONNECT_TIMEOUT_SECONDS,
      statementTimeoutMs: raw.IAM_SSO_API_DB_STATEMENT_TIMEOUT_MS,
    },
    port: raw.IAM_SSO_API_PORT,
    http: {
      drainTimeoutMs: raw.IAM_SSO_API_HTTP_DRAIN_TIMEOUT_MS,
      idleTimeoutSeconds: raw.IAM_SSO_API_HTTP_IDLE_TIMEOUT_SECONDS,
      maxRequestBodyBytes: raw.IAM_SSO_API_HTTP_MAX_REQUEST_BODY_BYTES,
    },
    hostname: raw.IAM_SSO_API_HOSTNAME,
    nodeEnv: raw.NODE_ENV,
    redis: {
      ...raw.IAM_SSO_API_REDIS_URL,
      commandTimeout: raw.IAM_SSO_API_REDIS_COMMAND_TIMEOUT_MS,
      maxRetriesPerRequest: raw.IAM_SSO_API_REDIS_MAX_RETRIES_PER_REQUEST,
    },
    clientCacheTtlSeconds: raw.IAM_SSO_API_CLIENT_CACHE_TTL_SECONDS,
    log: {
      level: raw.IAM_SSO_API_LOG_LEVEL,
      format: raw.IAM_SSO_API_LOG_FORMAT,
      extraRedactPaths: raw.IAM_SSO_API_LOG_EXTRA_REDACT_PATHS,
    },
    subjectFactsCacheTtlSeconds: raw.IAM_SSO_API_SUBJECT_FACTS_CACHE_TTL_SECONDS,
    failureEffectTimeoutMs: raw.IAM_SSO_API_FAILURE_EFFECT_TIMEOUT_MS,
    clientAuthRateLimit: {
      limit: raw.IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_MAX,
      windowSeconds: raw.IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_WINDOW_SECONDS,
    },
    customSso: {
      continuationTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS,
      authCodeTtlSeconds: raw.IAM_SSO_API_AUTH_CODE_TTL_SECONDS,
      tokenTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS,
      refreshAccessTokenTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS,
      refreshTokenGraceWindowMs: raw.IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS,
      projectionRetryAfterSeconds: raw.IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS,
    },
    sessionKernel: {
      namespace: raw.IAM_SSO_API_SESSION_KERNEL_NAMESPACE,
    },
    oidc: {
      currentJwkJson: raw.IAM_SSO_API_OIDC_CURRENT_JWK_JSON,
      previousJwkJson: raw.IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON,
      namespace: raw.IAM_SSO_API_OIDC_NAMESPACE,
      trustProxy: raw.IAM_SSO_API_OIDC_TRUST_PROXY,
      authorizationCodeTtlSeconds: raw.IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS,
      continuationTtlSeconds: raw.IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS,
      tokenTtlSeconds: raw.IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS,
      refreshAccessTokenTtlSeconds: raw.IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS,
      refreshTokenTtlSeconds: raw.IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS,
      refreshTokenGraceWindowMs: raw.IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS,
      logoutConfirmationTtlSeconds: raw.IAM_SSO_API_OIDC_LOGOUT_CONFIRMATION_TTL_SECONDS,
      cookieSecure:
        raw.IAM_SSO_API_OIDC_COOKIE_SECURE ?? raw.IAM_SSO_API_COOKIE_SECURE ?? raw.NODE_ENV === "production",
    },
    sso: {
      loginEndpoint: raw.IAM_SSO_API_LOGIN_ENDPOINT,
      origin: raw.IAM_SSO_API_SSO_ORIGIN,
      cookieSecure:
        raw.IAM_SSO_API_COOKIE_SECURE ??
        raw.IAM_SSO_API_OIDC_COOKIE_SECURE ??
        raw.IAM_SSO_API_SSO_ORIGIN.startsWith("https:"),
      authorizationEndpoint: raw.IAM_SSO_API_AUTHORIZATION_ENDPOINT,
      tokenRefreshEndpoint: raw.IAM_SSO_API_TOKEN_REFRESH_ENDPOINT,
      logoutEndpoint: raw.IAM_SSO_API_LOGOUT_ENDPOINT,
      thirdPartyOAEndpoint: raw.IAM_SSO_API_THIRDPARTY_OA_ENDPOINT,
    },
  };
}
