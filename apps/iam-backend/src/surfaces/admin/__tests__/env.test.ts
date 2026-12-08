import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { parseAdminApiEnv } from "../env";

function validEnv(): NodeJS.ProcessEnv {
  return {
    IAM_ADMIN_API_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_ADMIN_API_REDIS_URL: "redis://localhost:6379/0",
  };
}

describe("admin API environment", () => {
  let originalDatabaseUrl: string | undefined;

  beforeEach(() => {
    originalDatabaseUrl = process.env.DATABASE_URL;
  });

  afterEach(() => {
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  test("parses a database URL without changing the process environment", () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const databaseUrl = "postgresql://iam:password@different-host/iam";
    const env = parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_DATABASE_URL: databaseUrl });
    expect(env.databaseUrl).toBe(databaseUrl);
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });

  test("accepts production configuration without lookup secrets", () => {
    const env = parseAdminApiEnv({
      ...validEnv(),
      NODE_ENV: "production",
    });

    expect(env.nodeEnv).toBe("production");
    expect(env.sessionKernel.namespace).toBe("iam:session");
  });

  test("uses numeric defaults when environment overrides are blank", () => {
    const env = parseAdminApiEnv({
      ...validEnv(),
      IAM_ADMIN_API_PORT: "",
      IAM_ADMIN_API_PASSWORD_HASH_ROUNDS: "",
      IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH: "",
      IAM_ADMIN_API_USER_SESSION_TTL_SECONDS: "",
      IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS: "",
    });

    expect(env).toMatchObject({
      port: 30001,
      passwordHashRounds: 10,
      auth: { generatedPasswordLength: 8 },
      sessionKernel: { userSessionTtlSeconds: 86400, clientSessionTtlSeconds: 86400 },
    });
  });

  test.each([
    ["IAM_ADMIN_API_PORT", "3e4"],
    ["IAM_ADMIN_API_USER_SESSION_TTL_SECONDS", "1.0"],
    ["IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS", "60s"],
    ["IAM_ADMIN_API_PASSWORD_HASH_ROUNDS", "3"],
    ["IAM_ADMIN_API_PASSWORD_HASH_ROUNDS", "32"],
    ["IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH", "7"],
    ["IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH", "65"],
  ])("rejects %s=%s", (key, value) => {
    expect(() => parseAdminApiEnv({ ...validEnv(), [key]: value })).toThrow(key);
  });

  test("accepts a configured generated password length", () => {
    expect(
      parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_GENERATED_PASSWORD_LENGTH: "64" }).auth.generatedPasswordLength,
    ).toBe(64);
  });

  test.each([4, 31])("accepts a bcrypt cost of %i", (cost) => {
    expect(
      parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_PASSWORD_HASH_ROUNDS: String(cost) }).passwordHashRounds,
    ).toBe(cost);
  });

  test.each([undefined, "", " \t "])("treats an absent or blank hostname as unset (%j)", (value) => {
    expect(parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_HOSTNAME: value }).hostname).toBeUndefined();
  });

  test.each(["admin internal", "admin/internal"])("rejects an invalid hostname (%j)", (value) => {
    expect(() => parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_HOSTNAME: value })).toThrow("IAM_ADMIN_API_HOSTNAME");
  });

  test("trims the parsed PostgreSQL URL without changing DATABASE_URL", () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const databaseUrl = "postgresql://iam:password@postgres/iam";
    const env = parseAdminApiEnv({ ...validEnv(), IAM_ADMIN_API_DATABASE_URL: `  ${databaseUrl}  ` });
    expect(env.databaseUrl).toBe(databaseUrl);
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });

  test("configures root and client lifetimes independently", () => {
    const env = parseAdminApiEnv({
      ...validEnv(),
      IAM_ADMIN_API_USER_SESSION_TTL_SECONDS: "86400",
      IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS: "3600",
    });
    expect(env.sessionKernel).toEqual({
      namespace: "iam:session",
      userSessionTtlSeconds: 86400,
      clientSessionTtlSeconds: 3600,
    });
    for (const key of ["IAM_ADMIN_API_USER_SESSION_TTL_SECONDS", "IAM_ADMIN_API_CLIENT_SESSION_TTL_SECONDS"])
      expect(() => parseAdminApiEnv({ ...validEnv(), [key]: "0" })).toThrow();
  });

  test("maps a Redis URL to its complete connection configuration", () => {
    const env = parseAdminApiEnv({
      ...validEnv(),
      IAM_ADMIN_API_REDIS_URL: "redis://admin-user:p%40ss%3Aword@cache.local:6380/3",
    });
    expect(env.redis).toEqual({
      host: "cache.local",
      port: 6380,
      db: 3,
      username: "admin-user",
      password: "p@ss:word",
      commandTimeout: 3_000,
      maxRetriesPerRequest: 20,
    });
  });

  test("requires a Redis URL instead of separate connection fields", () => {
    expect(() =>
      parseAdminApiEnv({
        ...validEnv(),
        IAM_ADMIN_API_REDIS_URL: undefined,
        IAM_ADMIN_API_REDIS_HOST: "localhost",
        IAM_ADMIN_API_REDIS_PORT: "6379",
        IAM_ADMIN_API_REDIS_DB: "0",
      }),
    ).toThrow("IAM_ADMIN_API_REDIS_URL");
  });

  test("reports invalid configuration fields without exposing database or Redis credentials", () => {
    const invalid = {
      IAM_ADMIN_API_DATABASE_URL: "mysql://iam:database-secret@db/iam",
      IAM_ADMIN_API_REDIS_URL: "redis://iam:redis-secret@cache/not-a-db",
      NODE_ENV: "Production",
      IAM_ADMIN_API_LOG_LEVEL: "verbose",
      IAM_ADMIN_API_LOG_FORMAT: "text",
      IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: "iam/session",
    };
    const previousDatabaseUrl = process.env.DATABASE_URL;

    let diagnostic: string | undefined;
    try {
      parseAdminApiEnv(invalid);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      diagnostic = error.message;
    }

    expect(diagnostic).toMatch(/^Invalid Admin API configuration: /u);
    for (const key of Object.keys(invalid)) expect(diagnostic).toContain(key);
    expect(diagnostic).not.toContain("database-secret");
    expect(diagnostic).not.toContain("redis-secret");
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });
});
