import { expect, test } from "bun:test";
import { signingKeys } from "@backend/protocols/oidc/testing";
import { captureRejection } from "@iam/test-support/assertions";
import { createSsoApiApp } from "../bootstrap";
import { parseSsoApiEnv } from "../env";

const minimum = {
  IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
  IAM_SSO_API_DATABASE_URL: "postgres://fixture@localhost/iam",
  IAM_SSO_API_REDIS_URL: "redis://localhost:6379/1",
  IAM_SSO_API_SSO_ORIGIN: "https://iam.example/",
  IAM_SSO_API_OIDC_CURRENT_JWK_JSON: "validated by the signing-key owner at startup",
};

test("SSO API normalizes its public origin and defaults to its own port and protocol namespaces", () => {
  const env = parseSsoApiEnv({ ...minimum, NODE_ENV: "production" });
  expect(env).toMatchObject({
    port: 30002,
    oidc: { cookieSecure: true, namespace: "iam:oidc" },
    sessionKernel: { namespace: "iam:session" },
    sso: {
      origin: "https://iam.example",
      loginEndpoint: "/portal/login",
      authorizationEndpoint: "/sso/authorize",
      logoutEndpoint: "/sso/logout",
      thirdPartyOAEndpoint: "/sso/thirdparty/oa",
    },
  });
});

test("SSO API uses numeric defaults when environment overrides are blank", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_PORT: "",
    IAM_SSO_API_CUSTOM_SSO_TOKEN_TTL_SECONDS: "",
    IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS: "",
    IAM_SSO_API_AUTH_CODE_TTL_SECONDS: "",
    IAM_SSO_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: "",
    IAM_SSO_API_OIDC_AUTHORIZATION_CODE_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_CONTINUATION_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_TOKEN_TTL_SECONDS: "",
    IAM_SSO_API_OIDC_LOGOUT_CONFIRMATION_TTL_SECONDS: "",
  });

  expect(env).toMatchObject({
    port: 30002,
    customSso: {
      tokenTtlSeconds: 86400,
      authCodeTtlSeconds: 300,
      continuationTtlSeconds: 600,
      projectionRetryAfterSeconds: 3,
    },
    sessionKernel: { namespace: "iam:session" },
    oidc: {
      authorizationCodeTtlSeconds: 300,
      continuationTtlSeconds: 600,
      tokenTtlSeconds: 3600,
      logoutConfirmationTtlSeconds: 600,
    },
  });
});

const refreshDefaults = {
  refreshAccessTokenTtlSeconds: 900,
  refreshTokenTtlSeconds: 86_400,
  refreshTokenGraceWindowMs: 5_000,
};

test.each([undefined, "", " \t "])("SSO API defaults to online refresh settings for %j", (value) => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS: value,
    IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS: value,
    IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS: value,
    IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS: value,
    IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS: value,
    IAM_SSO_API_TOKEN_REFRESH_ENDPOINT: value,
  });

  expect(env.customSso).toMatchObject(refreshDefaults);
  expect(env.oidc).toMatchObject(refreshDefaults);
  expect(env.sso.tokenRefreshEndpoint).toBe("/sso/token/refresh");
});

test("SSO API configures each protocol's refresh TTLs and accepts a zero grace window", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS: "0",
    IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS: "100",
    IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS: "200",
    IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS: "300",
    IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS: "400",
    IAM_SSO_API_TOKEN_REFRESH_ENDPOINT: "/api/sso/token/refresh",
  });

  expect(env.oidc).toMatchObject({
    refreshAccessTokenTtlSeconds: 100,
    refreshTokenTtlSeconds: 200,
    refreshTokenGraceWindowMs: 0,
  });
  expect(env.customSso).toMatchObject({
    refreshAccessTokenTtlSeconds: 300,
    refreshTokenTtlSeconds: 400,
    refreshTokenGraceWindowMs: 0,
  });
  expect(env.sso.tokenRefreshEndpoint).toBe("/api/sso/token/refresh");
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
  ["IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS", "0"],
  ["IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS", "-1"],
  ["IAM_SSO_API_REFRESH_TOKEN_GRACE_WINDOW_MS", "60001"],
  ["IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS", "0"],
  ["IAM_SSO_API_OIDC_REFRESH_ACCESS_TOKEN_TTL_SECONDS", "315360001"],
  ["IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS", "1.5"],
  ["IAM_SSO_API_OIDC_REFRESH_TOKEN_TTL_SECONDS", "315360001"],
  ["IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS", "1s"],
  ["IAM_SSO_API_CUSTOM_SSO_REFRESH_ACCESS_TOKEN_TTL_SECONDS", "315360001"],
  ["IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS", "0"],
  ["IAM_SSO_API_CUSTOM_SSO_REFRESH_TOKEN_TTL_SECONDS", "315360001"],
])("SSO API rejects %s=%s", (key, value) => {
  expect(() => parseSsoApiEnv({ ...minimum, [key]: value })).toThrow(key);
});

test("SSO API configures Custom SSO continuation and Code TTLs independently", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_AUTH_CODE_TTL_SECONDS: "30",
    IAM_SSO_API_CUSTOM_SSO_CONTINUATION_TTL_SECONDS: "90",
  });
  expect(env.customSso).toMatchObject({ authCodeTtlSeconds: 30, continuationTtlSeconds: 90 });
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

test.each([undefined, "", "https://iam.example/oidc"])("SSO API requires an HTTP origin (%j)", (value) => {
  expect(() => parseSsoApiEnv({ ...minimum, IAM_SSO_API_SSO_ORIGIN: value })).toThrow("IAM_SSO_API_SSO_ORIGIN");
});

test.each([
  [undefined, undefined, true, false],
  ["false", undefined, false, false],
  ["true", undefined, true, true],
  [undefined, "false", false, false],
  ["true", "false", true, false],
  ["false", "true", false, true],
])("SSO and OIDC resolve their own cookie flag first (%j, %j)", (ssoOverride, oidcOverride, sso, oidc) => {
  const env = parseSsoApiEnv({
    ...minimum,
    NODE_ENV: "test",
    IAM_SSO_API_COOKIE_SECURE: ssoOverride,
    IAM_SSO_API_OIDC_COOKIE_SECURE: oidcOverride,
  });
  expect(env.sso.cookieSecure).toBe(sso);
  expect(env.oidc.cookieSecure).toBe(oidc);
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
  "IAM_SSO_API_TOKEN_REFRESH_ENDPOINT",
  "IAM_SSO_API_LOGOUT_ENDPOINT",
  "IAM_SSO_API_THIRDPARTY_OA_ENDPOINT",
])("SSO API requires safe root-relative navigation for %s", (key) => {
  for (const value of [
    "//example.com",
    "https://example.com/refresh",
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

test("SSO API reports signing configuration errors without exposing private key material", async () => {
  const current = signingKeys();
  const privateMarker = "SyntheticPrivateJwkMarker";
  const invalid = `{"d":${privateMarker}}`;
  for (const [currentKey, previousKey, slot, reason] of [
    [invalid, current, "CURRENT", "must be a valid RSA private signing JWK"],
    [current, invalid, "PREVIOUS", "must be a valid RSA private signing JWK"],
    [current, current, "PREVIOUS", "must have a different kid from the current signing key"],
  ]) {
    const env = parseSsoApiEnv({
      ...minimum,
      IAM_SSO_API_OIDC_CURRENT_JWK_JSON: currentKey,
      IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: previousKey,
    });
    const rejection = await captureRejection(createSsoApiApp({ env }));
    expect(rejection).toMatchObject({
      message: `Invalid SSO API configuration: IAM_SSO_API_OIDC_${slot}_JWK_JSON ${reason}`,
    });
  }
});

test("accepts overrides for cache expiry, client authentication and failure effects", () => {
  const env = parseSsoApiEnv({
    ...minimum,
    IAM_SSO_API_SUBJECT_FACTS_CACHE_TTL_SECONDS: "8",
    IAM_SSO_API_CLIENT_CACHE_TTL_SECONDS: "11",
    IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_MAX: "2",
    IAM_SSO_API_CLIENT_AUTH_RATE_LIMIT_WINDOW_SECONDS: "15",
    IAM_SSO_API_FAILURE_EFFECT_TIMEOUT_MS: "500",
  });
  expect(env).toMatchObject({
    subjectFactsCacheTtlSeconds: 8,
    clientCacheTtlSeconds: 11,
    clientAuthRateLimit: { limit: 2, windowSeconds: 15 },
    failureEffectTimeoutMs: 500,
  });

  expect(() => parseSsoApiEnv({ ...minimum, IAM_SSO_API_FAILURE_EFFECT_TIMEOUT_MS: "5001" })).toThrow(
    "IAM_SSO_API_FAILURE_EFFECT_TIMEOUT_MS",
  );
});

test("client SSO peppers use the selected 32-byte key and reject invalid or unknown versions", () => {
  const base = minimum;
  const { clientSsoSecretPeppers } = parseSsoApiEnv(base);
  expect(clientSsoSecretPeppers.activeKeyVersion).toBe("v1");
  expect(clientSsoSecretPeppers.peppers.get("v1")).toEqual(Buffer.alloc(32, 0xab));
  for (const value of [undefined, "", "not-json", "{}", '{"v1":"aabb"}', JSON.stringify({ v1: "zz".repeat(32) })]) {
    expect(() => parseSsoApiEnv({ ...base, IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: value })).toThrow(
      "IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON",
    );
  }
  expect(() => parseSsoApiEnv({ ...base, IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: "unknown" })).toThrow(
    "IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION",
  );
  const rotated = parseSsoApiEnv({
    ...base,
    IAM_SSO_API_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: "v2",
    IAM_SSO_API_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32), v2: "cd".repeat(32) }),
  });
  expect(rotated.clientSsoSecretPeppers.activeKeyVersion).toBe("v2");
  expect(rotated.clientSsoSecretPeppers.peppers.get("v2")).toEqual(Buffer.alloc(32, 0xcd));
});
