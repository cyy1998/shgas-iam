import { describe, expect, test } from "bun:test";
import { parseAuthApiEnv } from "../env";

const pepper = "a3f88408bed63458e9610aa2a66ff9f3dd81e23545a3b7e9eb5a4c79e4d63f19";
const callbackUrl = "https://iam.example.com:8443/sso/wechat-qr/mobile/callback";

function validEnv(): NodeJS.ProcessEnv {
  return {
    IAM_AUTH_API_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_AUTH_API_REDIS_URL: "redis://localhost:6379/0",
    IAM_AUTH_API_SMS_SIGNATURE_KEY: "sms-signature",
    IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: JSON.stringify({ v1: pepper }),
    IAM_AUTH_API_SMS_URL: "https://sms.example.com/send",
    IAM_AUTH_API_WECHAT_CORP_ID: "corp-id",
    IAM_AUTH_API_WECHAT_CORP_SECRET: "corp-secret",
    IAM_AUTH_API_SSO_ORIGIN: "https://iam.example.com",
    IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: "2026-05-primary",
    IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: JSON.stringify({
      "2026-05-primary": "private-key",
    }),
  };
}

describe("Auth API environment", () => {
  test("exports grouped runtime config from IAM_API raw env", () => {
    const env = parseAuthApiEnv(validEnv());

    expect(env.databaseUrl).toBe("postgresql://iam:password@localhost/iam");
    expect(env.redis.host).toBe("localhost");
    expect(env.log.format).toBe("auto");
    expect(env.sso.origin).toBe("https://iam.example.com");
    expect(env.sso.projectionRetryAfterSeconds).toBe(3);
    expect(env.loginCredential.privateKeysByKid["2026-05-primary"]).toBe("private-key");
  });

  test("defaults external integrations and the mobile page brand", () => {
    const env = parseAuthApiEnv(validEnv());

    expect(env.sso.brandName).toBe("上海燃气 IAM");
    expect(env.integrations).toMatchObject({
      sms: { origin: "SHGAS", timeoutMs: 10_000, successCode: "0000" },
      wechat: {
        apiBaseUrl: "https://qyapi.weixin.qq.com",
        oauthAuthorizeUrl: "https://open.weixin.qq.com/connect/oauth2/authorize",
        timeoutMs: 8_000,
      },
    });
  });

  test("parses custom SMS, WeChat and mobile page settings", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_BRAND_NAME: " Example IAM ",
      IAM_AUTH_API_SMS_ORIGIN: " EXAMPLE ",
      IAM_AUTH_API_SMS_TIMEOUT_MS: "4200",
      IAM_AUTH_API_SMS_SUCCESS_CODE: "0012",
      IAM_AUTH_API_WECHAT_API_BASE_URL: "http://wechat-gateway/wecom",
      IAM_AUTH_API_WECHAT_OAUTH_AUTHORIZE_URL: "https://wechat.example.test/authorize",
      IAM_AUTH_API_WECHAT_REQUEST_TIMEOUT_MS: "2200",
    });

    expect(env.sso.brandName).toBe("Example IAM");
    expect(env.integrations).toMatchObject({
      sms: { origin: "EXAMPLE", timeoutMs: 4200, successCode: "0012" },
      wechat: {
        apiBaseUrl: "http://wechat-gateway/wecom",
        oauthAuthorizeUrl: "https://wechat.example.test/authorize",
        timeoutMs: 2200,
      },
    });
  });

  test("uses numeric defaults when environment overrides are blank", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_PORT: "",
      IAM_AUTH_API_PASSWORD_HASH_ROUNDS: "",
      IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: "",
      IAM_AUTH_API_CAP_CHALLENGE_TTL_MS: "",
      IAM_AUTH_API_CAP_TOKEN_TTL_SECONDS: "",
      IAM_AUTH_API_HUMAN_VERIFICATION_WINDOW_SECONDS: "",
      IAM_AUTH_API_HUMAN_VERIFICATION_LOGIN_FAILURE_THRESHOLD: "",
      IAM_AUTH_API_HUMAN_VERIFICATION_LOOKUP_THRESHOLD: "",
      IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS: "",
      IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS: "",
      IAM_AUTH_API_USER_SESSION_TTL_SECONDS: "",
      IAM_AUTH_API_CLIENT_SESSION_TTL_SECONDS: "",
    });

    expect(env).toMatchObject({
      port: 30000,
      passwordHashRounds: 10,
      sso: { projectionRetryAfterSeconds: 3 },
      cap: { challengeTtlMs: 600_000, tokenTtlSeconds: 600 },
      humanVerification: { windowSeconds: 600, loginFailureThreshold: 3, lookupThreshold: 20 },
      loginCredential: { maxSkewMs: 300_000, nonceTtlSeconds: 660 },
      sessionKernel: { userSessionTtlSeconds: 86400, clientSessionTtlSeconds: 86400 },
    });
  });

  test.each([
    ["IAM_AUTH_API_PORT", "3e4"],
    ["IAM_AUTH_API_USER_SESSION_TTL_SECONDS", "1.0"],
    ["IAM_AUTH_API_HUMAN_VERIFICATION_LOGIN_FAILURE_THRESHOLD", "3failures"],
    ["IAM_AUTH_API_PASSWORD_HASH_ROUNDS", "3"],
    ["IAM_AUTH_API_PASSWORD_HASH_ROUNDS", "32"],
    ["IAM_AUTH_API_SMS_TIMEOUT_MS", "0"],
    ["IAM_AUTH_API_WECHAT_API_BASE_URL", "ftp://wechat.example.test"],
    ["IAM_AUTH_API_WECHAT_OAUTH_AUTHORIZE_URL", "authorize"],
    ["IAM_AUTH_API_WECHAT_REQUEST_TIMEOUT_MS", "-1"],
  ])("rejects %s=%s", (key, value) => {
    expect(() => parseAuthApiEnv({ ...validEnv(), [key]: value })).toThrow(key);
  });

  test.each([4, 31])("accepts a bcrypt cost of %i", (cost) => {
    expect(parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_PASSWORD_HASH_ROUNDS: String(cost) }).passwordHashRounds).toBe(
      cost,
    );
  });

  test("accepts only positive Custom SSO projection retry hints", () => {
    expect(
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: "7",
      }).sso.projectionRetryAfterSeconds,
    ).toBe(7);
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_CUSTOM_SSO_PROJECTION_RETRY_AFTER_SECONDS: "0",
      }),
    ).toThrow();
  });

  test.each([
    ["360", "300000"],
    ["600", "300000"],
    ["600", "300001"],
  ])(
    "rejects a login credential nonce lifetime (%ss) not strictly greater than twice max skew (%sms)",
    (nonceTtlSeconds, maxSkewMs) => {
      expect(() =>
        parseAuthApiEnv({
          ...validEnv(),
          IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS: nonceTtlSeconds,
          IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS: maxSkewMs,
        }),
      ).toThrow(
        "IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS in milliseconds must be strictly greater than 2 * IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS",
      );
    },
  );

  test("accepts a login credential nonce lifetime strictly greater than twice the allowed clock skew", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_LOGIN_CREDENTIAL_NONCE_TTL_SECONDS: "601",
      IAM_AUTH_API_LOGIN_CREDENTIAL_MAX_SKEW_MS: "300000",
    });

    expect(env.loginCredential).toMatchObject({ nonceTtlSeconds: 601, maxSkewMs: 300_000 });
  });

  test("trims the configured listener hostname and treats blanks as unset", () => {
    expect(parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_HOSTNAME: " 127.0.0.1 " }).hostname).toBe("127.0.0.1");
    expect(parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_HOSTNAME: " \t " }).hostname).toBeUndefined();
  });

  test("loads OTP defaults and a versioned pepper without changing the SMS gateway config", () => {
    const { smsChallenge } = parseAuthApiEnv(validEnv());
    expect(smsChallenge).toMatchObject({
      ttlSeconds: 300,
      maxAttempts: 5,
      cooldownSeconds: 60,
      hourlyLimit: 5,
      dailyLimit: 10,
      maxConcurrentSends: 32,
      activeKeyVersion: "v1",
    });
    expect(smsChallenge.peppersByVersion.get("v1")).toEqual(Buffer.from(pepper, "hex"));
  });

  test("accepts OTP overrides and two configured generations", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION: "v2",
      IAM_AUTH_API_SMS_OTP_PEPPERS_JSON: JSON.stringify({ v1: pepper, v2: `29${pepper.slice(2)}` }),
      IAM_AUTH_API_SMS_OTP_TTL_SECONDS: "240",
      IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS: "4",
      IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS: "30",
      IAM_AUTH_API_SMS_OTP_HOURLY_LIMIT: "3",
      IAM_AUTH_API_SMS_OTP_DAILY_LIMIT: "9",
      IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS: "2",
    });
    expect(env.smsChallenge).toMatchObject({
      ttlSeconds: 240,
      maxAttempts: 4,
      cooldownSeconds: 30,
      hourlyLimit: 3,
      dailyLimit: 9,
      maxConcurrentSends: 2,
      activeKeyVersion: "v2",
    });
    expect(Array.from(env.smsChallenge.peppersByVersion.keys())).toEqual(["v1", "v2"]);
  });

  test.each([
    ["IAM_AUTH_API_SMS_OTP_PEPPERS_JSON", undefined, "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON"],
    ["IAM_AUTH_API_SMS_OTP_PEPPERS_JSON", '{"v1":"sensitive-input"}', "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON"],
    ["IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION", "v2", "IAM_AUTH_API_SMS_OTP_ACTIVE_KEY_VERSION"],
    ["IAM_AUTH_API_SMS_OTP_TTL_SECONDS", "0", "IAM_AUTH_API_SMS_OTP_TTL_SECONDS"],
    ["IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS", "0", "IAM_AUTH_API_SMS_OTP_MAX_ATTEMPTS"],
    ["IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS", "-1", "IAM_AUTH_API_SMS_OTP_COOLDOWN_SECONDS"],
    ["IAM_AUTH_API_SMS_OTP_DAILY_LIMIT", "4", "IAM_AUTH_API_SMS_OTP_DAILY_LIMIT"],
    ["IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS", "0", "IAM_AUTH_API_SMS_OTP_MAX_CONCURRENT_SENDS"],
    ["IAM_AUTH_API_CAP_SECRET", pepper, "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON"],
    ["IAM_AUTH_API_SMS_SIGNATURE_KEY", pepper.toUpperCase(), "IAM_AUTH_API_SMS_OTP_PEPPERS_JSON"],
  ])("rejects unsafe OTP startup configuration from %s without disclosing values", (key, value, expected) => {
    let error: unknown;
    try {
      parseAuthApiEnv({ ...validEnv(), [key]: value });
    } catch (caught) {
      error = caught;
    }
    const message = String(error);
    expect(message).toContain(expected);
    expect(message).not.toMatch(/sensitive-input|a3f88408/iu);
  });

  test("rejects a malformed SMS gateway URL", () => {
    expect(() => parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_SMS_URL: "http:///send" })).toThrow(
      "IAM_AUTH_API_SMS_URL",
    );
  });

  test.each([
    "http://10.0.0.1:8080/send?source=iam",
    "https://[fd00::1]:8443/send",
    "http://localhost:8080/send",
    "http://sms-gateway/send",
    "https://sms.example.test/send",
  ])("configures SMS with gateway %s", (url) => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_SMS_URL: ` ${url} `,
      IAM_AUTH_API_SMS_SIGNATURE_KEY: " sms-signature ",
    });

    expect(env.integrations.sms).toMatchObject({ url, signatureKey: "sms-signature" });
  });

  test.each(["development", "test", "production"])("requires both SMS settings in %s", (nodeEnv) => {
    for (const key of ["IAM_AUTH_API_SMS_URL", "IAM_AUTH_API_SMS_SIGNATURE_KEY"]) {
      expect(() => parseAuthApiEnv({ ...validEnv(), NODE_ENV: nodeEnv, [key]: undefined })).toThrow(key);
    }
  });

  test("uses the CAP defaults when the configured values are blank", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_CAP_SITE_KEY: "",
      IAM_AUTH_API_CAP_SECRET: " \t ",
    });

    expect(env.cap).toMatchObject({ siteKey: "iam-sso", secret: "dev-cap-secret-change-me" });
  });

  test.each([undefined, " \t ", "dev-cap-secret-change-me"])(
    "rejects an unset or development CAP secret in production (%j)",
    (secret) => {
      expect(() =>
        parseAuthApiEnv({
          ...validEnv(),
          NODE_ENV: "production",
          IAM_AUTH_API_CAP_ENABLED: "true",
          IAM_AUTH_API_CAP_SECRET: secret,
        }),
      ).toThrow(
        "IAM_AUTH_API_CAP_SECRET is required and must not use the development default when CAP is enabled in production",
      );
    },
  );

  test("accepts an explicitly configured CAP secret in production", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      NODE_ENV: "production",
      IAM_AUTH_API_CAP_ENABLED: "true",
      IAM_AUTH_API_CAP_SECRET: " production-cap-fixture ",
    });
    expect(env.cap).toMatchObject({ enabled: true, secret: "production-cap-fixture" });
  });

  test.each([
    ["https://iam.example.com", undefined, true],
    ["http://iam.example.com", undefined, false],
    ["https://iam.example.com", "false", false],
    ["http://iam.example.com", "true", true],
  ])("resolves cookie security for %s with override %j", (origin, override, secure) => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_SSO_ORIGIN: origin,
      IAM_AUTH_API_COOKIE_SECURE: override,
    });
    expect(env.sso.cookieSecure).toBe(secure);
  });

  test.each([
    "IAM_AUTH_API_SMS_SIGNATURE_KEY",
    "IAM_AUTH_API_WECHAT_CORP_ID",
    "IAM_AUTH_API_WECHAT_CORP_SECRET",
    "IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID",
  ])("rejects a blank %s", (key) => {
    expect(() => parseAuthApiEnv({ ...validEnv(), [key]: " \t " })).toThrow(`${key} must not be blank`);
  });

  test("reports invalid settings with fixed rules and redacts credentials and private keys", () => {
    let error: unknown;
    try {
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_DATABASE_URL: "mysql://iam:db-secret@db/iam",
        IAM_AUTH_API_REDIS_URL: "http://iam:redis-secret@cache/0",
        IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON: '{"primary":"private-secret"',
      });
    } catch (cause) {
      error = cause;
    }

    const message = String(error);
    expect(message).toContain("IAM_AUTH_API_DATABASE_URL must be a PostgreSQL URL");
    expect(message).toContain("IAM_AUTH_API_REDIS_URL");
    expect(message).toContain("IAM_AUTH_API_LOGIN_CREDENTIAL_PRIVATE_KEYS_JSON must be a JSON object");
    expect(message).not.toMatch(/db-secret|redis-secret|private-secret/u);
  });

  test.each([
    ["NODE_ENV", "Production"],
    ["IAM_AUTH_API_LOG_LEVEL", "verbose"],
    ["IAM_AUTH_API_LOG_FORMAT", "text"],
    ["IAM_AUTH_API_HOSTNAME", "auth/internal"],
    ["IAM_AUTH_API_SESSION_KERNEL_NAMESPACE", "invalid namespace"],
    ["IAM_AUTH_API_OIDC_NAMESPACE", "invalid/namespace"],
  ])("rejects an invalid %s", (key, value) => {
    expect(() => parseAuthApiEnv({ ...validEnv(), [key]: value })).toThrow(key);
  });

  test("maps a Redis URL to its complete connection configuration", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_REDIS_URL: "redis://api-user:p%40ss%3Aword@cache.local:6380/3",
    });
    expect(env.redis).toEqual({
      host: "cache.local",
      port: 6380,
      db: 3,
      username: "api-user",
      password: "p@ss:word",
      commandTimeout: 3_000,
      maxRetriesPerRequest: 20,
    });
  });

  test("requires a Redis URL instead of separate connection fields", () => {
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_REDIS_URL: undefined,
        IAM_AUTH_API_REDIS_HOST: "localhost",
        IAM_AUTH_API_REDIS_PORT: "6379",
        IAM_AUTH_API_REDIS_DB: "0",
      }),
    ).toThrow("IAM_AUTH_API_REDIS_URL");
  });

  test("accepts production configuration with the default port and shared namespaces", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      NODE_ENV: "production",
    });

    expect(env.nodeEnv).toBe("production");
    expect(env.port).toBe(30000);
    expect(env.sessionKernel.namespace).toBe("iam:session");
    expect(env.oidc).toEqual({ namespace: "iam:oidc" });
  });

  test.each([
    "ftp://iam.example.com",
    "https://user:password@iam.example.com",
    "https://iam.example.com/path",
    "https://iam.example.com?entry=internal",
    "https://iam.example.com#fragment",
    " https://iam.example.com",
    "https://iam.example.com/\\path",
    "not-an-origin",
    "",
    undefined,
  ])("rejects invalid or missing SSO origin %s", (origin) => {
    expect(() => parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_SSO_ORIGIN: origin })).toThrow(
      "IAM_AUTH_API_SSO_ORIGIN",
    );
  });

  test("normalizes the configured SSO origin", () => {
    const env = parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_SSO_ORIGIN: "https://IAM.EXAMPLE.COM:443/" });
    expect(env.sso.origin).toBe("https://iam.example.com");
  });

  test("disables both WeChat QR capabilities when their variables are blank", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: "",
      IAM_AUTH_API_WECHAT_QR_AGENT_ID: "",
      IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: "",
    });
    expect(env.integrations.wechat.qr).toEqual({ desktop: null, mobile: null });
  });

  test("enables desktop WeChat QR with the configured mobile origin alone", () => {
    const mobileOrigin = "https://mobile.example.com";
    const env = parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: mobileOrigin });
    expect(env.integrations.wechat.qr).toEqual({ desktop: { mobileOrigin }, mobile: null });
  });

  test("enables mobile WeChat QR with AgentId and an HTTPS callback on the SSO hostname", () => {
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_SSO_ORIGIN: "http://iam.example.com:8080",
      IAM_AUTH_API_WECHAT_QR_AGENT_ID: "1000001",
      IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: callbackUrl,
    });
    expect(env.integrations.wechat.qr).toEqual({ desktop: null, mobile: { agentId: "1000001", callbackUrl } });
  });

  test("allows both WeChat QR capabilities on the same hostname", () => {
    const mobileOrigin = "https://iam.example.com:8443";
    const env = parseAuthApiEnv({
      ...validEnv(),
      IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: mobileOrigin,
      IAM_AUTH_API_WECHAT_QR_AGENT_ID: "1000001",
      IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: callbackUrl,
    });
    expect(env.integrations.wechat.qr).toEqual({
      desktop: { mobileOrigin },
      mobile: { agentId: "1000001", callbackUrl },
    });
  });

  test.each([
    "http://mobile.example.com",
    "https://mobile.example.com/",
    "https://mobile.example.com/path",
    "https://mobile.example.com?query=1",
    "https://mobile.example.com#fragment",
    "https://user:password@mobile.example.com",
    "https://MOBILE.example.com:443",
    " https://mobile.example.com",
    "not-an-origin",
  ])("rejects a noncanonical or non-HTTPS WeChat QR mobile origin %s", (origin) => {
    expect(() => parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN: origin })).toThrow(
      "IAM_AUTH_API_WECHAT_QR_MOBILE_ORIGIN",
    );
  });

  test.each([
    undefined,
    "http://iam.example.com/sso/wechat-qr/mobile/callback",
    "https://another.example.com/sso/wechat-qr/mobile/callback",
    "https://iam.example.com/sso/wechat-qr/mobile/callback?source=1",
    "https://iam.example.com/sso/wechat-qr/mobile/callback#fragment",
    `${callbackUrl}?`,
    `${callbackUrl}#`,
    "https://user:password@iam.example.com/sso/wechat-qr/mobile/callback",
    "https://iam.example.com:443/sso/wechat-qr/mobile/callback",
    "https://iam.example.com/other-path",
  ])("rejects a missing or invalid WeChat QR callback %s when AgentId is set", (callback) => {
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_WECHAT_QR_AGENT_ID: "1000001",
        IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: callback,
      }),
    ).toThrow("IAM_AUTH_API_WECHAT_QR_CALLBACK_URL");
  });

  test.each([undefined, "agent-1"])("rejects a missing or invalid AgentId %s when the callback is set", (agentId) => {
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_WECHAT_QR_AGENT_ID: agentId,
        IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: callbackUrl,
      }),
    ).toThrow("IAM_AUTH_API_WECHAT_QR_AGENT_ID");
  });

  test("reports an invalid SSO origin when the WeChat QR callback is configured", () => {
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        IAM_AUTH_API_SSO_ORIGIN: "invalid-origin",
        IAM_AUTH_API_WECHAT_QR_AGENT_ID: "1000001",
        IAM_AUTH_API_WECHAT_QR_CALLBACK_URL: "https://iam.example.com/sso/wechat-qr/mobile/callback",
      }),
    ).toThrow("IAM_AUTH_API_SSO_ORIGIN");
  });

  test("still requires a configured active login credential key in production", () => {
    expect(() =>
      parseAuthApiEnv({
        ...validEnv(),
        NODE_ENV: "production",
        IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID: "missing",
      }),
    ).toThrow("IAM_AUTH_API_LOGIN_CREDENTIAL_ACTIVE_KID must exist");
  });
});

test("accepts explicit proxy subnets and rejects an all-address trust boundary", () => {
  const env = parseAuthApiEnv({
    ...validEnv(),
    IAM_AUTH_API_TRUSTED_PROXY_CIDRS: "192.0.2.1/32, 2001:db8::/64",
  });
  expect(env.trustedProxyCidrs).toEqual(["192.0.2.1/32", "2001:db8::/64"]);
  for (const cidr of ["0.0.0.0/0", "::/0", "127.0.0.1/33", "invalid"]) {
    expect(() => parseAuthApiEnv({ ...validEnv(), IAM_AUTH_API_TRUSTED_PROXY_CIDRS: cidr })).toThrow(
      "IAM_AUTH_API_TRUSTED_PROXY_CIDRS",
    );
  }
});

test("parses transport, login policy and cache overrides from Auth API variables", () => {
  const env = parseAuthApiEnv({
    ...validEnv(),
    IAM_AUTH_API_DB_POOL_MAX: "200",
    IAM_AUTH_API_DB_IDLE_TIMEOUT_SECONDS: "0",
    IAM_AUTH_API_DB_CONNECT_TIMEOUT_SECONDS: "2",
    IAM_AUTH_API_DB_STATEMENT_TIMEOUT_MS: "1200",
    IAM_AUTH_API_HTTP_DRAIN_TIMEOUT_MS: "250",
    IAM_AUTH_API_HTTP_IDLE_TIMEOUT_SECONDS: "0",
    IAM_AUTH_API_HTTP_MAX_REQUEST_BODY_BYTES: "4096",
    IAM_AUTH_API_REDIS_URL: "rediss://cache/1",
    IAM_AUTH_API_REDIS_COMMAND_TIMEOUT_MS: "750",
    IAM_AUTH_API_REDIS_MAX_RETRIES_PER_REQUEST: "0",
    IAM_AUTH_API_LOG_EXTRA_REDACT_PATHS: " payload.otp, , extensions.token ",
    IAM_AUTH_API_CLIENT_CACHE_TTL_SECONDS: "6",
    IAM_AUTH_API_SUBJECT_ACCESS_CACHE_TTL_SECONDS: "3",
    IAM_AUTH_API_LOGIN_FAILURE_THRESHOLD: "2",
    IAM_AUTH_API_LOGIN_FAILURE_WINDOW_SECONDS: "60",
    IAM_AUTH_API_LOGIN_RESTRICTION_DURATION_SECONDS: "90",
    IAM_AUTH_API_IMAGE_CAPTCHA_CHALLENGE_TTL_MS: "1000",
    IAM_AUTH_API_IMAGE_CAPTCHA_TICKET_TTL_MS: "2000",
    IAM_AUTH_API_IMAGE_CAPTCHA_PROOF_TTL_MS: "3000",
    IAM_AUTH_API_IMAGE_CAPTCHA_IP_RATE_LIMIT: "4",
    IAM_AUTH_API_CAP_CHALLENGE_COUNT: "5",
    IAM_AUTH_API_CAP_CHALLENGE_DIFFICULTY: "6",
    IAM_AUTH_API_SMS_SEND_IP_RATE_LIMIT: "7",
    IAM_AUTH_API_SMS_SEND_IP_WINDOW_MS: "4000",
    IAM_AUTH_API_OA_LOGIN_MAX_SKEW_MS: "5000",
    IAM_AUTH_API_WECHAT_QR_TTL_SECONDS: "30",
  });

  expect(env).toMatchObject({
    dbPool: { max: 200, idleTimeoutSeconds: 0, connectTimeoutSeconds: 2, statementTimeoutMs: 1200 },
    http: { drainTimeoutMs: 250, idleTimeoutSeconds: 0, maxRequestBodyBytes: 4096 },
    redis: { tls: true, db: 1, commandTimeout: 750, maxRetriesPerRequest: 0 },
    log: { extraRedactPaths: ["payload.otp", "extensions.token"] },
    loginRestriction: { failureThreshold: 2, failureWindowSeconds: 60, restrictionDurationSeconds: 90 },
    imageCaptcha: { challengeTtlMs: 1000, ticketTtlMs: 2000, proofTtlMs: 3000, ipRateLimit: 4 },
    cap: { challengeCount: 5, challengeDifficulty: 6 },
    smsSendRateLimit: { limit: 7, windowMs: 4000 },
    oaLoginMaxSkewMs: 5000,
    wechatQrTtlSeconds: 30,
    clientCacheTtlSeconds: 6,
    subjectAccessCacheTtlSeconds: 3,
  });
});

test.each([
  ["IAM_AUTH_API_DB_POOL_MAX", "201"],
  ["IAM_AUTH_API_DB_IDLE_TIMEOUT_SECONDS", "-1"],
  ["IAM_AUTH_API_DB_CONNECT_TIMEOUT_SECONDS", "0"],
  ["IAM_AUTH_API_DB_STATEMENT_TIMEOUT_MS", "1.5"],
  ["IAM_AUTH_API_HTTP_DRAIN_TIMEOUT_MS", "0"],
  ["IAM_AUTH_API_HTTP_IDLE_TIMEOUT_SECONDS", "256"],
  ["IAM_AUTH_API_HTTP_MAX_REQUEST_BODY_BYTES", "1023"],
  ["IAM_AUTH_API_REDIS_COMMAND_TIMEOUT_MS", "0"],
  ["IAM_AUTH_API_REDIS_MAX_RETRIES_PER_REQUEST", "-1"],
  ["IAM_AUTH_API_CAP_CHALLENGE_DIFFICULTY", "9"],
])("rejects an out-of-range %s", (key, value) => {
  expect(() => parseAuthApiEnv({ ...validEnv(), [key]: value })).toThrow(key);
});
