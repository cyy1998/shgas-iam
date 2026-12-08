import { describe, expect, test } from "bun:test";
import { parseIntegrationApiEnv } from "../env";

const baseEnv = {
  IAM_INTEGRATION_API_DATABASE_URL: "postgresql://iam:password@db/iam",
  IAM_INTEGRATION_API_REDIS_URL: "redis://cache:6379/0",
};

describe("Integration API environment", () => {
  test("uses numeric defaults when environment overrides are blank", () => {
    const env = parseIntegrationApiEnv({
      ...baseEnv,
      IAM_INTEGRATION_API_PORT: "",
      IAM_INTEGRATION_API_RETRY_AFTER_SECONDS: "",
      IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS: "",
      IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS: "",
    });

    expect(env).toMatchObject({
      port: 30005,
      http: { retryAfterSeconds: 3, drainTimeoutMs: 5000 },
      dbPool: { max: 10, idleTimeoutSeconds: 30, connectTimeoutSeconds: 5 },
      internal: { poolMax: 5, statementTimeoutMs: 2000, handlerTimeoutMs: 5000 },
      sessionKernel: { userSessionTtlSeconds: 86400, clientSessionTtlSeconds: 86400 },
    });
  });

  test("configures a positive retry interval for HTTP dependency failures", () => {
    expect(
      parseIntegrationApiEnv({ ...baseEnv, IAM_INTEGRATION_API_RETRY_AFTER_SECONDS: "7" }).http.retryAfterSeconds,
    ).toBe(7);
    expect(() => parseIntegrationApiEnv({ ...baseEnv, IAM_INTEGRATION_API_RETRY_AFTER_SECONDS: "0" })).toThrow(
      "IAM_INTEGRATION_API_RETRY_AFTER_SECONDS",
    );
  });

  test.each([
    "http://10.0.0.1:8080/send?source=iam",
    "https://[fd00::1]:8443/send",
    "http://localhost:8080/send",
    "http://sms-gateway/send",
    "https://sms.example.test/send",
  ])("configures production welcome SMS with gateway %s", (smsUrl) => {
    const env = parseIntegrationApiEnv({
      ...baseEnv,
      NODE_ENV: "production",
      IAM_INTEGRATION_API_SMS_URL: ` ${smsUrl} `,
      IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: " sms-signature ",
    });

    expect(env.sms).toEqual({ smsUrl, signatureKey: "sms-signature", origin: "SHGAS", timeoutMs: 10_000 });
  });

  test("uses the existing purveyor welcome defaults when overrides are blank", () => {
    const env = parseIntegrationApiEnv({
      ...baseEnv,
      IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL: "",
      IAM_INTEGRATION_API_PURVEYOR_WELCOME_SIGN_NAME: "",
      IAM_INTEGRATION_API_PURVEYOR_DEFAULT_POSITION_CODE: "",
    });

    expect(env.purveyor).toEqual({
      portalUrl: "https://tender.shgas.com.cn/tender-portal/",
      welcomeSignName: "上海燃气有限公司",
      defaultPositionCode: "P001",
    });
  });

  test("parses custom production welcome SMS and purveyor settings", () => {
    const env = parseIntegrationApiEnv({
      ...baseEnv,
      NODE_ENV: "production",
      IAM_INTEGRATION_API_SMS_URL: "http://sms-gateway/send",
      IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "sms-signature",
      IAM_INTEGRATION_API_SMS_ORIGIN: "SUPPLIER",
      IAM_INTEGRATION_API_SMS_TIMEOUT_MS: "4400",
      IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL: "http://purveyor-portal/register/",
      IAM_INTEGRATION_API_PURVEYOR_WELCOME_SIGN_NAME: " Example Co ",
      IAM_INTEGRATION_API_PURVEYOR_DEFAULT_POSITION_CODE: "PARTNER",
    });

    expect(env.sms).toMatchObject({ origin: "SUPPLIER", timeoutMs: 4400 });
    expect(env.purveyor).toEqual({
      portalUrl: "http://purveyor-portal/register/",
      welcomeSignName: "Example Co",
      defaultPositionCode: "PARTNER",
    });
  });

  test("defaults to development and treats blank hostname and SMS settings as unset", () => {
    const env = parseIntegrationApiEnv({
      ...baseEnv,
      IAM_INTEGRATION_API_HOSTNAME: " \t ",
      IAM_INTEGRATION_API_SMS_URL: "",
      IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: " \t ",
    });

    expect(env).toMatchObject({
      nodeEnv: "development",
      hostname: undefined,
      sms: undefined,
      log: { level: "info", format: "auto" },
    });
  });

  test.each(["development", "test"])("leaves welcome SMS disabled in %s", (nodeEnv) => {
    expect(parseIntegrationApiEnv({ ...baseEnv, NODE_ENV: nodeEnv }).sms).toBeUndefined();
    expect(
      parseIntegrationApiEnv({
        ...baseEnv,
        NODE_ENV: nodeEnv,
        IAM_INTEGRATION_API_SMS_URL: "http://sms-gateway/send",
        IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "sms-signature",
      }).sms,
    ).toBeUndefined();
  });

  test.each([
    ["IAM_INTEGRATION_API_SMS_URL", undefined],
    ["IAM_INTEGRATION_API_SMS_SIGNATURE_KEY", " \t "],
  ])("requires %s for production welcome SMS", (key, value) => {
    expect(() =>
      parseIntegrationApiEnv({
        ...baseEnv,
        NODE_ENV: "production",
        IAM_INTEGRATION_API_SMS_URL: "http://sms-gateway/send",
        IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "sms-signature",
        [key]: value,
      }),
    ).toThrow(`${key} Required for production welcome SMS`);
  });

  test("reports invalid settings with fixed rules and redacts credentials", () => {
    let error: unknown;
    try {
      parseIntegrationApiEnv({
        ...baseEnv,
        IAM_INTEGRATION_API_DATABASE_URL: "mysql://iam:db-secret@db/iam",
        IAM_INTEGRATION_API_REDIS_URL: "http://iam:redis-secret@cache/0",
        IAM_INTEGRATION_API_SMS_URL: "ftp://iam:sms-secret@sms-gateway/send",
      });
    } catch (cause) {
      error = cause;
    }

    const message = String(error);
    expect(message).toContain("IAM_INTEGRATION_API_DATABASE_URL must be a PostgreSQL URL");
    expect(message).toContain("IAM_INTEGRATION_API_REDIS_URL");
    expect(message).toContain("IAM_INTEGRATION_API_SMS_URL must be an HTTP(S) URL");
    expect(message).not.toMatch(/db-secret|redis-secret|sms-secret/u);
  });

  test.each([
    ["NODE_ENV", "prod"],
    ["IAM_INTEGRATION_API_PORT", "3e4"],
    ["IAM_INTEGRATION_API_USER_SESSION_TTL_SECONDS", "1.0"],
    ["IAM_INTEGRATION_API_CLIENT_SESSION_TTL_SECONDS", "60s"],
    ["IAM_INTEGRATION_API_LOG_LEVEL", "verbose"],
    ["IAM_INTEGRATION_API_LOG_FORMAT", "text"],
    ["IAM_INTEGRATION_API_HOSTNAME", "bad/hostname"],
    ["IAM_INTEGRATION_API_SESSION_KERNEL_NAMESPACE", "invalid namespace"],
    ["IAM_INTEGRATION_API_SMS_TIMEOUT_MS", "0"],
    ["IAM_INTEGRATION_API_PURVEYOR_PORTAL_URL", "ftp://purveyor.example.test/"],
  ])("rejects an invalid %s", (key, value) => {
    expect(() => parseIntegrationApiEnv({ ...baseEnv, [key]: value })).toThrow(key);
  });
});

test("Integration API accepts independent primary and internal query limits", () => {
  const env = parseIntegrationApiEnv({
    IAM_INTEGRATION_API_DATABASE_URL: "postgresql://localhost/iam",
    IAM_INTEGRATION_API_REDIS_URL: "redis://localhost",
    IAM_INTEGRATION_API_DB_POOL_MAX: "12",
    IAM_INTEGRATION_API_DB_IDLE_TIMEOUT_SECONDS: "0",
    IAM_INTEGRATION_API_DB_CONNECT_TIMEOUT_SECONDS: "9",
    IAM_INTEGRATION_API_DB_STATEMENT_TIMEOUT_MS: "3000",
    IAM_INTEGRATION_API_INTERNAL_QUERY_POOL_MAX: "4",
    IAM_INTEGRATION_API_INTERNAL_STATEMENT_TIMEOUT_MS: "600",
    IAM_INTEGRATION_API_INTERNAL_HANDLER_TIMEOUT_MS: "750",
  });
  expect(env).toMatchObject({
    dbPool: { max: 12, idleTimeoutSeconds: 0, connectTimeoutSeconds: 9, statementTimeoutMs: 3000 },
    internal: { poolMax: 4, statementTimeoutMs: 600, handlerTimeoutMs: 750 },
  });
});
