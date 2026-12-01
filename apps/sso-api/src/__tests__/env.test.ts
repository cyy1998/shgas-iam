import { expect, test } from "bun:test";
import { parseSsoApiEnv } from "../env";

const minimum = {
  IAM_SSO_API_DATABASE_URL: "postgres://fixture@localhost/iam",
  IAM_SSO_API_REDIS_URL: "redis://localhost:6379/1",
  IAM_SSO_API_SSO_INTERNAL_ORIGIN: "https://iam.internal/",
  IAM_SSO_API_SSO_EXTERNAL_ORIGIN: "https://iam.example",
  IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "validated by the signing-key owner at startup",
};

test("SSO API defaults to its own port, protocol namespaces and disabled QR", () => {
  const env = parseSsoApiEnv({ ...minimum, NODE_ENV: "production", IAM_AUTH_API_WECHAT_QR_ENABLED: "true" });
  expect(env).toMatchObject({
    port: 30002,
    wechatQrEnabled: false,
    oidc: { cookieSecure: true, namespace: "iam:oidc" },
    sessionKernel: { namespace: "iam:session" },
    sso: {
      internalOrigin: "https://iam.internal",
      externalOrigin: "https://iam.example",
      loginEndpoint: "/portal/login",
      authorizationEndpoint: "/sso/authorize",
      logoutEndpoint: "/sso/logout",
      thirdPartyOAEndpoint: "/sso/thirdparty/oa",
    },
  });
  expect(parseSsoApiEnv({ ...minimum, IAM_SSO_API_WECHAT_QR_ENABLED: "true" }).wechatQrEnabled).toBe(true);
});

test("SSO API uses numeric defaults when environment overrides are blank", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_PORT: "",
    IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS: "",
    IAM_SSO_API_AUTH_CODE_TTL_SECONDS: "",
    IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: "",
    IAM_SSO_API_USER_SESSION_TTL_SECONDS: "",
    IAM_SSO_API_CLIENT_SESSION_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_LOGOUT_CONFIRMATION_TTL_SECONDS: "",
  });

  expect(env).toMatchObject({
    port: 30002,
    customSso: { tokenTtlSeconds: 86400, authCodeTtlSeconds: 300, projectionRetryAfterSeconds: 3 },
    sessionKernel: { userSessionTtlSeconds: 86400, clientSessionTtlSeconds: 86400 },
    oidc: {
      authorizationCodeTtlSeconds: 300,
      continuationTtlSeconds: 600,
      tokenTtlSeconds: 3600,
      logoutConfirmationTtlSeconds: 600,
    },
  });
});

test("SSO API rejects an unrecognized OIDC cookie security flag", () => {
  expect(() => parseSsoApiEnv({ ...minimum, NODE_ENV: "production", IAM_SSO_API_OIDC_COOKIE_SECURE: "tru" })).toThrow(
    "IAM_SSO_API_OIDC_COOKIE_SECURE",
  );
});

test.each([
  ["IAM_SSO_API_PORT", "3e4"],
  ["IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS", "1.0"],
  ["IAM_SSO_API_AUTH_CODE_TTL_SECONDS", "60s"],
])("SSO API rejects %s=%s", (key, value) => {
  expect(() => parseSsoApiEnv({ ...minimum, [key]: value })).toThrow(key);
});

test.each([
  ["production", "", true],
  ["test", " \t ", false],
  ["production", " OFF ", false],
  ["development", " YeS ", true],
])("SSO API resolves OIDC cookie security in %s with %j", (nodeEnv, value, cookieSecure) => {
  const env = parseSsoApiEnv({ ...minimum, NODE_ENV: nodeEnv, IAM_SSO_API_OIDC_COOKIE_SECURE: value });

  expect(env.oidc.cookieSecure).toBe(cookieSecure);
});

test("SSO API rejects an IAM Entry origin with a path", () => {
  expect(() => parseSsoApiEnv({ ...minimum, IAM_SSO_API_SSO_INTERNAL_ORIGIN: "https://iam.internal/oidc" })).toThrow(
    "IAM_SSO_API_SSO_INTERNAL_ORIGIN",
  );
});

test.each([undefined, "", " \t "])("SSO API requires a nonblank current JWK value (%j)", (value) => {
  expect(() => parseSsoApiEnv({ ...minimum, IAM_SSO_API_OIDC_CURRENT_JWK_JSON: value })).toThrow(
    "IAM_SSO_API_OIDC_CURRENT_JWK_JSON",
  );
});

test("SSO API trims JWK values before handing them to the signing-key owner", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "  current-key-fixture\n",
    IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: "  previous-key-fixture\n",
  });
  expect(env.oidc).toMatchObject({ currentJwkJson: "current-key-fixture", previousJwkJson: "previous-key-fixture" });
});

test.each([
  "IAM_SSO_API_LOGIN_ENDPOINT",
  "IAM_SSO_API_AUTHORIZATION_ENDPOINT",
  "IAM_SSO_API_LOGOUT_ENDPOINT",
  "IAM_SSO_API_THIRDPARTY_OA_ENDPOINT",
])("SSO API requires safe root-relative navigation for %s", (key) => {
  for (const value of [
    "//example.com",
    "/sso/my login",
    " /sso/authorize",
    "/sso/authorize ",
    "/\\example.com",
    "sso/authorize",
  ]) {
    expect(() => parseSsoApiEnv({ ...minimum, [key]: value })).toThrow(key);
  }
});

test("SSO API defaults blank endpoints and preserves configured root-relative paths", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_LOGIN_ENDPOINT: "  ",
    IAM_SSO_API_AUTHORIZATION_ENDPOINT: "/custom/authorize/?mode=sso#form",
    IAM_SSO_API_LOGOUT_ENDPOINT: "",
    IAM_SSO_API_THIRDPARTY_OA_ENDPOINT: "/custom/oa/",
  });
  expect(env.sso).toMatchObject({
    loginEndpoint: "/portal/login",
    authorizationEndpoint: "/custom/authorize/?mode=sso#form",
    logoutEndpoint: "/sso/logout",
    thirdPartyOAEndpoint: "/custom/oa/",
  });
});

test("SSO API reports invalid configuration fields without exposing credentials or JWK values", () => {
  const invalid = {
    IAM_SSO_API_DATABASE_URL: "mysql://iam:database-secret@db/iam",
    IAM_SSO_API_REDIS_URL: "redis://iam:redis-secret@cache/not-a-db",
    NODE_ENV: "prod",
    IAM_SSO_API_LOG_LEVEL: "verbose",
    IAM_SSO_API_LOG_FORMAT: "text",
    IAM_SSO_API_HOSTNAME: "iam/internal",
    IAM_SSO_API_SESSION_KERNEL_NAMESPACE: "iam/session",
    IAM_SSO_API_OIDC_NAMESPACE: "iam/oidc",
  };
  const currentJwk = '{"d":"current-jwk-secret"}';
  const previousJwk = '{"d":"previous-jwk-secret"}';

  let diagnostic: string | undefined;
  try {
    parseSsoApiEnv({
      ...minimum,
      ...invalid,
      IAM_SSO_API_OIDC_CURRENT_JWK_JSON: currentJwk,
      IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: previousJwk,
    });
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    diagnostic = error.message;
  }

  expect(diagnostic).toMatch(/^Invalid SSO API configuration: /u);
  for (const key of Object.keys(invalid)) expect(diagnostic).toContain(key);
  for (const secret of ["database-secret", "redis-secret", "current-jwk-secret", "previous-jwk-secret"]) {
    expect(diagnostic).not.toContain(secret);
  }
});
