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
} from "@backend/platform/runtime/env-schema";
import { z } from "zod";

const RawEnvSchema = z.object({
  NODE_ENV: backendEnvFields.nodeEnv,
  IAM_SSO_API_DATABASE_URL: backendEnvFields.databaseUrl,
  IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS: intString({ default: 86400, min: 1 }),
  IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
  IAM_SSO_API_AUTH_CODE_TTL_SECONDS: intString({ default: 300, min: 1 }),
  IAM_SSO_API_PORT: portString(30002),
  IAM_SSO_API_HOSTNAME: optionalHostnameString(),
  IAM_SSO_API_REDIS_URL: backendEnvFields.redisUrl,
  IAM_SSO_API_LOGIN_ENDPOINT: rootRelativePathString("/portal/login"),
  IAM_SSO_API_SSO_ORIGIN: httpOriginString(),
  IAM_SSO_API_COOKIE_SECURE: optionalBooleanString(),
  IAM_SSO_API_AUTHORIZATION_ENDPOINT: rootRelativePathString("/sso/authorize"),
  IAM_SSO_API_LOGOUT_ENDPOINT: rootRelativePathString("/sso/logout"),
  IAM_SSO_API_THIRDPARTY_OA_ENDPOINT: rootRelativePathString("/sso/thirdparty/oa"),
  IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: intString({ default: 3, min: 1 }),
  IAM_SSO_API_LOG_LEVEL: backendEnvFields.logLevel,
  IAM_SSO_API_LOG_FORMAT: backendEnvFields.logFormat,
  IAM_SSO_API_SESSION_KERNEL_NAMESPACE: backendEnvFields.sessionKernelNamespace,
  IAM_SSO_API_USER_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
  IAM_SSO_API_CLIENT_SESSION_TTL_SECONDS: backendEnvFields.sessionTtlSeconds,
  IAM_SSO_API_OIDC_CURRENT_JWK_JSON: nonEmptyString(),
  IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: optionalNonEmptyString(),
  IAM_SSO_API_OIDC_NAMESPACE: namespaceString("iam:oidc"),
  IAM_SSO_API_OIDC_TRUST_PROXY: booleanString(true),
  IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS: intString({ default: 300, min: 1 }),
  IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
  IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS: intString({ default: 3600, min: 1 }),
  IAM_SSO_API_OIDC_LOGOUT_CONFIRMATION_TTL_SECONDS: intString({ default: 600, min: 1 }),
  IAM_SSO_API_OIDC_COOKIE_SECURE: optionalBooleanString(),
});

export type Env = ReturnType<typeof parseSsoApiEnv>;

export function parseSsoApiEnv(source: NodeJS.ProcessEnv = process.env) {
  const raw = parseEnvSchema(RawEnvSchema, source, { label: "SSO API" });
  return {
    databaseUrl: raw.IAM_SSO_API_DATABASE_URL,
    port: raw.IAM_SSO_API_PORT,
    hostname: raw.IAM_SSO_API_HOSTNAME,
    nodeEnv: raw.NODE_ENV,
    redis: raw.IAM_SSO_API_REDIS_URL,
    log: { level: raw.IAM_SSO_API_LOG_LEVEL, format: raw.IAM_SSO_API_LOG_FORMAT },
    customSso: {
      continuationTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS,
      authCodeTtlSeconds: raw.IAM_SSO_API_AUTH_CODE_TTL_SECONDS,
      tokenTtlSeconds: raw.IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS,
      projectionRetryAfterSeconds: raw.IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS,
    },
    sessionKernel: {
      namespace: raw.IAM_SSO_API_SESSION_KERNEL_NAMESPACE,
      userSessionTtlSeconds: raw.IAM_SSO_API_USER_SESSION_TTL_SECONDS,
      clientSessionTtlSeconds: raw.IAM_SSO_API_CLIENT_SESSION_TTL_SECONDS,
    },
    oidc: {
      currentJwkJson: raw.IAM_SSO_API_OIDC_CURRENT_JWK_JSON,
      previousJwkJson: raw.IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON,
      namespace: raw.IAM_SSO_API_OIDC_NAMESPACE,
      trustProxy: raw.IAM_SSO_API_OIDC_TRUST_PROXY,
      authorizationCodeTtlSeconds: raw.IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS,
      continuationTtlSeconds: raw.IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS,
      tokenTtlSeconds: raw.IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS,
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
      logoutEndpoint: raw.IAM_SSO_API_LOGOUT_ENDPOINT,
      thirdPartyOAEndpoint: raw.IAM_SSO_API_THIRDPARTY_OA_ENDPOINT,
    },
  };
}
