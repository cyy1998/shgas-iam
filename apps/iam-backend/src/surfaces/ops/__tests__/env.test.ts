import { expect, test } from "bun:test";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import {
  parseEmploymentCommandEnv,
  parseInitializationCommandEnv,
  parseMigrationCommandEnv,
  parseOpsRedisEnv,
  parseOrganizationDocumentBackfillCommandEnv,
  parseOrganizationDocumentVerifyCommandEnv,
  parsePostgresMaintenanceEnv,
  parseUserDocumentCommandEnv,
  parseUserDocumentPostgresReadinessCommandEnv,
} from "../env";

test("initialization configures bcrypt cost independently of document maintenance", () => {
  const source = {
    IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v1: "ab".repeat(32) }),
    IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam",
  };
  expect(parseInitializationCommandEnv(source).passwordHashRounds).toBe(12);
  expect(parseInitializationCommandEnv({ ...source, IAM_OPS_PASSWORD_HASH_ROUNDS: "4" }).passwordHashRounds).toBe(4);
  for (const rounds of ["3", "32"]) {
    expect(() =>
      parseInitializationCommandEnv({ ...source, IAM_OPS_PASSWORD_HASH_ROUNDS: rounds }, { write() {} }),
    ).toThrow("Invalid Ops configuration");
  }
  expect(
    parseUserDocumentPostgresReadinessCommandEnv({ ...source, IAM_OPS_PASSWORD_HASH_ROUNDS: "invalid" }).databaseUrl,
  ).toBe(source.IAM_OPS_DATABASE_URL);
});

test("audit maintenance validates only its PostgreSQL URL and never changes global database configuration", () => {
  const previous = process.env.DATABASE_URL;
  expect(
    parsePostgresMaintenanceEnv({
      IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam?options=-csearch_path%3Daudit",
      IAM_OPS_REDIS_URL: "invalid-unused",
      IAM_OPS_LOG_FORMAT: "invalid-unused",
    }),
  ).toEqual({ databaseUrl: "postgresql://iam:password@localhost/iam?options=-csearch_path%3Daudit" });
  for (const databaseUrl of [undefined, "", "not-a-url", "https://localhost/iam"])
    expect(() =>
      parsePostgresMaintenanceEnv({
        IAM_OPS_DATABASE_URL: databaseUrl,
        DATABASE_URL: "postgresql://unused/iam",
      }),
    ).toThrow();
  expect(parsePostgresMaintenanceEnv({ IAM_OPS_DATABASE_URL: "postgres://iam:password@localhost/iam" })).toEqual({
    databaseUrl: "postgres://iam:password@localhost/iam",
  });
  expect(process.env.DATABASE_URL).toBe(previous);
});

test("PostgreSQL gate configuration ignores unrelated Redis and repair-only values", () => {
  expect(
    parseUserDocumentPostgresReadinessCommandEnv({
      IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam",
      IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE: "25",
      IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: "200",
      IAM_OPS_REDIS_URL: "invalid-unused",
      IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS: "invalid-unused",
    }),
  ).toEqual({
    databaseUrl: "postgresql://iam:password@localhost/iam",
    nodeEnv: "development",
    log: { level: "info", format: "auto", extraRedactPaths: undefined },
    userDocument: { rebuildBatchSize: 25, backfillBatchSize: 200 },
  });
});

test("document maintenance needs no Redis and defaults blank numeric settings", () => {
  const source = {
    IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE: "",
    IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE: "",
    IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS: "",
    IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE: "",
    IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: "",
  };

  expect(parseUserDocumentCommandEnv(source).userDocument).toEqual({
    rebuildBatchSize: 100,
    backfillBatchSize: 500,
    repairStaleSeconds: 300,
  });
  expect(parseOrganizationDocumentBackfillCommandEnv(source).organizationDocument).toEqual({
    backfillBatchSize: 500,
    repairStaleSeconds: 300,
  });
});

test.each([
  [parseUserDocumentCommandEnv, "IAM_OPS_USER_DOCUMENT_REBUILD_BATCH_SIZE", "1e2"],
  [parseUserDocumentCommandEnv, "IAM_OPS_USER_DOCUMENT_BACKFILL_BATCH_SIZE", "500.0"],
  [parseUserDocumentCommandEnv, "IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS", "86401"],
  [parseOrganizationDocumentBackfillCommandEnv, "IAM_OPS_ORGANIZATION_DOCUMENT_BACKFILL_BATCH_SIZE", "0x10"],
  [parseOrganizationDocumentBackfillCommandEnv, "IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS", "86401"],
] as const)("document maintenance rejects an invalid numeric setting", (parseCommandEnv, key, value) => {
  const output: string[] = [];
  expect(() =>
    parseCommandEnv(
      {
        IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam",
        IAM_OPS_REDIS_URL: "redis://localhost:6379/0",
        [key]: value,
      },
      { write: (line) => output.push(line) },
    ),
  ).toThrow(/^Invalid Ops configuration$/u);
  expect(output).toEqual([`Invalid Ops configuration: ${key}\n`]);
});

test("PostgreSQL command configuration honors logging overrides without requiring Redis", () => {
  const source = {
    IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    NODE_ENV: "production",
    IAM_OPS_LOG_LEVEL: "warn",
    IAM_OPS_LOG_FORMAT: "json",
    IAM_OPS_REDIS_URL: "invalid-unused",
    IAM_OPS_USER_DOCUMENT_REPAIR_STALE_SECONDS: "invalid-unused",
    IAM_OPS_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: "invalid-unused",
  };
  for (const parseCommandEnv of [
    parseEmploymentCommandEnv,
    parseOrganizationDocumentVerifyCommandEnv,
    parseUserDocumentPostgresReadinessCommandEnv,
  ]) {
    expect(parseCommandEnv(source)).toMatchObject({
      databaseUrl: source.IAM_OPS_DATABASE_URL,
      nodeEnv: "production",
      log: { level: "warn", format: "json" },
    });
  }
});

test("Redis maintenance requires its own URL and preserves encoded authentication", () => {
  expect(
    parseOpsRedisEnv({ IAM_OPS_REDIS_URL: "redis://ops%3Areader:%20secret%40%2F%20@LOCALHOST:6390/12" }),
  ).toMatchObject({ host: "LOCALHOST", port: 6390, db: 12, username: "ops:reader", password: " secret@/ " });
  expect(parseOpsRedisEnv({ IAM_OPS_REDIS_URL: "redis://127.0.0.1" })).toMatchObject({
    host: "127.0.0.1",
    port: 6379,
    db: 0,
  });
  expect(() => parseOpsRedisEnv({ IAM_WORKER_REDIS_URL: "redis://127.0.0.1:6379/0" })).toThrow(
    "Invalid Ops configuration",
  );
});

test("maintenance URLs are validated without rendering supplied credentials", () => {
  const secretUrl = "redis://private-user:private-password@host/invalid-db";
  const output: string[] = [];
  const write = process.stderr.write;
  try {
    process.stderr.write = (value) => {
      output.push(String(value));
      return true;
    };
    expect(() => parseOpsRedisEnv({ IAM_OPS_REDIS_URL: secretUrl })).toThrow("Invalid Ops configuration");
  } finally {
    process.stderr.write = write;
  }
  expect(output.join("")).toContain("IAM_OPS_REDIS_URL");
  expect(output.join("")).not.toContain("private-");
  expect(output.join("")).not.toContain(secretUrl);
});

test("PostgreSQL command errors name each invalid setting on stderr and throw a fixed error", () => {
  const output: string[] = [];
  expect(() =>
    parseEmploymentCommandEnv(
      {
        IAM_OPS_DATABASE_URL: "postgresql://ops:private-password@post\tgres/iam",
        IAM_OPS_LOG_LEVEL: "private-invalid-level",
      },
      { write: (line) => output.push(line) },
    ),
  ).toThrow(/^Invalid Ops configuration$/u);
  expect(output).toEqual(["Invalid Ops configuration: IAM_OPS_DATABASE_URL, IAM_OPS_LOG_LEVEL\n"]);
});

test("Redis test resources remain separate from the normalized runtime database", () => {
  expect(() =>
    requireDedicatedRedisTestUrl({
      environment: {
        IAM_TEST_REDIS_URL: "redis://test-reader:test-password@LOCALHOST/0",
        IAM_OPS_REDIS_URL: "redis://runtime-writer:runtime-password@localhost:6379/0",
      },
    }),
  ).toThrow("must not identify the same Redis database as IAM_OPS_REDIS_URL");
  const separateDb = "redis://reader:password@localhost/1";
  expect(
    requireDedicatedRedisTestUrl({
      environment: { IAM_TEST_REDIS_URL: separateDb, IAM_OPS_REDIS_URL: "redis://localhost:6379/0" },
    }),
  ).toBe(separateDb);
  expect(() =>
    requireDedicatedRedisTestUrl({
      environment: {
        IAM_TEST_REDIS_URL: "redis://localhost/1",
        IAM_OPS_REDIS_URL: "redis://private-user:private-password@localhost/invalid-db",
      },
    }),
  ).toThrow("IAM_OPS_REDIS_URL must contain a valid Redis database number");
});

test("migration accepts omitted or empty peppers and validates supplied peppers before connecting", () => {
  const source = { IAM_OPS_DATABASE_URL: "postgresql://localhost/iam", IAM_OPS_MIGRATIONS_FOLDER: "migrations" };
  expect(parseMigrationCommandEnv(source).clientSsoSecretPeppers).toBeUndefined();
  const withPeppers = (value: string) => ({ ...source, IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: value });
  expect(parseMigrationCommandEnv(withPeppers("")).clientSsoSecretPeppers).toBeUndefined();
  const key = "ab".repeat(32);
  const json = JSON.stringify({ v2: key });
  for (const invalid of ["not-json", "{}", json]) {
    const output: string[] = [];
    expect(() => parseMigrationCommandEnv(withPeppers(invalid), { write: (line) => output.push(line) })).toThrow(
      "Invalid Ops configuration",
    );
    expect(output.join("")).not.toContain(key);
  }
  const env = parseMigrationCommandEnv({ ...withPeppers(json), IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: "v2" });
  expect(env.clientSsoSecretPeppers?.peppers.get("v2")).toEqual(Buffer.alloc(32, 0xab));
});

test("initialization requires an active client SSO pepper", () => {
  const source = { IAM_OPS_DATABASE_URL: "postgresql://iam:password@localhost/iam" };
  const configured = { ...source, IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: JSON.stringify({ v2: "ab".repeat(32) }) };
  for (const env of [source, configured, { ...source, IAM_OPS_CLIENT_SSO_SECRET_PEPPERS_JSON: "{}" }]) {
    expect(() => parseInitializationCommandEnv(env, { write() {} })).toThrow("Invalid Ops configuration");
  }
  const { clientSsoSecretPeppers } = parseInitializationCommandEnv({
    ...configured,
    IAM_OPS_CLIENT_SSO_SECRET_ACTIVE_KEY_VERSION: "v2",
  });
  expect(clientSsoSecretPeppers.activeKeyVersion).toBe("v2");
  expect(clientSsoSecretPeppers.peppers.get("v2")).toEqual(Buffer.alloc(32, 0xab));
});
