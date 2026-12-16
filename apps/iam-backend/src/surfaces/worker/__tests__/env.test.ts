import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import { parseDocumentRepairInvocation, parseWorkerEnv } from "../env";

function validEnv(): NodeJS.ProcessEnv {
  return {
    IAM_WORKER_ENABLED_MODULES: "user-document,organization-document",
    IAM_WORKER_DATABASE_URL: "postgresql://iam:password@localhost/iam",
    IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
  };
}

describe("worker environment", () => {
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
    const env = parseWorkerEnv({ ...validEnv(), IAM_WORKER_DATABASE_URL: databaseUrl });
    expect(env.databaseUrl).toBe(databaseUrl);
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });

  test.each(["IAM_WORKER_HEALTH_PATH", "IAM_WORKER_BULL_BOARD_PATH"])("requires %s to be a pathname", (key) => {
    for (const suffix of ["?", "?private-query", "#", "#private-fragment"]) {
      expect(() => parseWorkerEnv({ ...validEnv(), [key]: `/status${suffix}` })).toThrow(
        new Error(`Invalid Worker configuration: ${key} must not include a query or a fragment`),
      );
    }
  });

  test.each(["isolated-but-unconsumed", ""])(
    "startup redacts a non-default Organization Document queue prefix",
    (prefix) => {
      const previousDatabaseUrl = process.env.DATABASE_URL;
      expect(() =>
        parseWorkerEnv({
          ...validEnv(),
          IAM_WORKER_DATABASE_URL: "postgresql://iam:password@different-host/iam",
          IAM_WORKER_ORGANIZATION_DOCUMENT_QUEUE_PREFIX: prefix,
        }),
      ).toThrow(
        new Error(
          "Invalid Worker configuration: IAM_WORKER_ORGANIZATION_DOCUMENT_QUEUE_PREFIX must be an allowed value",
        ),
      );
      expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
    },
  );

  test("exports grouped runtime config from IAM_WORKER raw env", () => {
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_ENABLED_MODULES: "user-document",
      IAM_WORKER_HTTP_PORT: "30003",
      IAM_WORKER_BULL_BOARD_ENABLED: "true",
      IAM_WORKER_BULL_BOARD_USERNAME: "ops",
      IAM_WORKER_BULL_BOARD_PASSWORD: "secret",
      IAM_WORKER_BULL_BOARD_READ_ONLY: "false",
      IAM_WORKER_USER_DOCUMENT_CONCURRENCY: "4",
      IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE: "25",
      IAM_WORKER_USER_DOCUMENT_REPAIR_STALE_SECONDS: "600",
      IAM_WORKER_ORGANIZATION_DOCUMENT_QUEUE_PREFIX: "iam",
    });

    expect(env.databaseUrl).toBe("postgresql://iam:password@localhost/iam");
    expect(env.redis.host).toBe("localhost");
    expect(env.modules.enabled).toEqual({ mode: "list", keys: ["user-document"] });
    expect(env.dashboard.enabled).toBe(true);
    expect(env.dashboard.readOnly).toBe(false);
    expect(env.userDocument).toEqual({
      concurrency: 4,
      rebuildBatchSize: 25,
      repairStaleSeconds: 600,
      repair: { enabled: false, intervalMs: 60_000, limit: 500, deadlineMs: 30_000 },
    });
    expect(env.organizationDocument).toEqual({
      concurrency: 2,
      repairStaleSeconds: 300,
      repair: { enabled: false, intervalMs: 60_000, limit: 500, deadlineMs: 30_000 },
    });
    expect("IAM_WORKER_DATABASE_URL" in env).toBe(false);
  });

  test("requires the app Redis URL without falling back to a global Redis URL", () => {
    expect(() =>
      parseWorkerEnv({ ...validEnv(), IAM_WORKER_REDIS_URL: undefined, REDIS_URL: "redis://localhost:6379/0" }),
    ).toThrow("IAM_WORKER_REDIS_URL");
  });

  test("blank numeric settings use the Worker defaults", () => {
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_HTTP_PORT: "",
      IAM_WORKER_USER_DOCUMENT_CONCURRENCY: "",
      IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE: "",
      IAM_WORKER_USER_DOCUMENT_REPAIR_STALE_SECONDS: "",
      IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "",
      IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT: "",
      IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "",
      IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY: "",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: "",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS: "",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT: "",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS: "",
    });

    expect(env.http.port).toBe(30003);
    expect(env.userDocument).toEqual({
      concurrency: 2,
      rebuildBatchSize: 100,
      repairStaleSeconds: 300,
      repair: { enabled: false, intervalMs: 60_000, limit: 500, deadlineMs: 30_000 },
    });
    expect(env.organizationDocument).toEqual({
      concurrency: 2,
      repairStaleSeconds: 300,
      repair: { enabled: false, intervalMs: 60_000, limit: 500, deadlineMs: 30_000 },
    });
  });

  test.each([
    ["IAM_WORKER_DATABASE_URL", "mysql://worker:private-db-password@postgres/iam"],
    ["IAM_WORKER_HEALTH_PATH", "//private-health-host/path"],
    ["IAM_WORKER_BULL_BOARD_PATH", "https://private-dashboard-host/path"],
    ["IAM_WORKER_ENABLED_MODULES", ", ,"],
    ["IAM_WORKER_ENABLED_MODULES", "user-document, private-unknown-module"],
    ["IAM_WORKER_BULL_BOARD_QUEUES", "private-unknown-queue"],
    ["IAM_WORKER_LOG_LEVEL", "private-invalid-level"],
    ["IAM_WORKER_LOG_FORMAT", "private-invalid-format"],
    ["IAM_WORKER_HTTP_HOSTNAME", "private-host/path"],
    ["NODE_ENV", "private-invalid-env"],
  ])("rejects invalid %s with a redacted startup diagnostic", (key, value) => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    let failure: unknown;
    try {
      parseWorkerEnv({ ...validEnv(), [key]: value });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(String(failure)).toContain(`Invalid Worker configuration: ${key}`);
    expect(String(failure)).not.toContain(value);
    expect(String(failure)).not.toContain("private-");
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });

  test("normalizes safe routes and trims the validated database URL without changing DATABASE_URL", () => {
    const previousDatabaseUrl = process.env.DATABASE_URL;
    const databaseUrl = "postgresql:///iam?host=/var/run/postgresql";
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_DATABASE_URL: `  ${databaseUrl}  `,
      IAM_WORKER_HTTP_HOSTNAME: "  ",
      IAM_WORKER_HEALTH_PATH: " /status/// ",
      IAM_WORKER_BULL_BOARD_PATH: " /queues/ ",
    });

    expect(env.http.hostname).toBeUndefined();
    expect(env.http.healthPath).toBe("/status");
    expect(env.dashboard.path).toBe("/queues");
    expect(env.databaseUrl).toBe(databaseUrl);
    expect(process.env.DATABASE_URL).toBe(previousDatabaseUrl);
  });

  test("preserves Redis TLS and decoded URL credentials in the isolated repair input", () => {
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_REDIS_URL: "rediss://repair%40user:p%40ss%3Aword@[::1]:6380/2",
    });
    expect(env.redis).toEqual({
      host: "::1",
      port: 6380,
      db: 2,
      username: "repair@user",
      tls: true,
      password: "p@ss:word",
      commandTimeout: 3_000,
      maxRetriesPerRequest: 20,
    });
    const invocation = parseDocumentRepairInvocation({
      IAM_WORKER_DOCUMENT_REPAIR_INPUT: JSON.stringify({
        document: "user",
        postgresInvocationId: "7e4fd09a-8ddb-488f-88e5-e0c24cbdf761",
        limit: 100,
        deadlineMs: 10_000,
        env,
      }),
    });
    expect(invocation.env.redis).toEqual(env.redis);
  });

  test.each([
    ["databaseUrl", "mysql://worker:private-repair-password@postgres/iam", "must be a PostgreSQL URL"],
    ["log", { level: "private-invalid-repair-level", format: "json" }, "must be an allowed value"],
  ] as const)("rejects invalid isolated repair %s with a redacted diagnostic", (key, value, rule) => {
    const env = parseWorkerEnv(validEnv());
    expect(() =>
      parseDocumentRepairInvocation({
        IAM_WORKER_DOCUMENT_REPAIR_INPUT: JSON.stringify({
          document: "user",
          postgresInvocationId: "7e4fd09a-8ddb-488f-88e5-e0c24cbdf761",
          limit: 100,
          deadlineMs: 10_000,
          env: { ...env, [key]: value },
        }),
      }),
    ).toThrow(new Error(`Invalid Worker repair configuration: IAM_WORKER_DOCUMENT_REPAIR_INPUT ${rule}`));
  });

  test("reports malformed repair JSON without quoting it", () => {
    expect(() =>
      parseDocumentRepairInvocation({
        IAM_WORKER_DOCUMENT_REPAIR_INPUT: '{"password":"private-repair-password",invalid}',
      }),
    ).toThrow(/^Invalid Worker repair configuration: IAM_WORKER_DOCUMENT_REPAIR_INPUT must be valid JSON$/u);
  });

  test.each(["userDocument", "organizationDocument"] as const)(
    "rejects an isolated repair invocation with excessive %s staleness",
    (document) => {
      const env = parseWorkerEnv(validEnv());
      expect(() =>
        parseDocumentRepairInvocation({
          IAM_WORKER_DOCUMENT_REPAIR_INPUT: JSON.stringify({
            document: document === "userDocument" ? "user" : "organization",
            postgresInvocationId: "7e4fd09a-8ddb-488f-88e5-e0c24cbdf761",
            limit: 100,
            deadlineMs: 10_000,
            env: { ...env, [document]: { ...env[document], repairStaleSeconds: 86_401 } },
          }),
        }),
      ).toThrow(
        new Error("Invalid Worker repair configuration: IAM_WORKER_DOCUMENT_REPAIR_INPUT must meet the maximum limit"),
      );
    },
  );

  test("parses an enabled User Document repair schedule", () => {
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_USER_DOCUMENT_REPAIR_ENABLED: "true",
      IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS: "15000",
      IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT: "100",
      IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS: "15000",
    });
    expect(env.userDocument.repair).toEqual({ enabled: true, intervalMs: 15_000, limit: 100, deadlineMs: 15_000 });
    expect(env.organizationDocument.repair.enabled).toBe(false);
  });

  test("configures Organization Document repair independently from User Document repair", () => {
    const env = parseWorkerEnv({
      ...validEnv(),
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED: "true",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS: "45000",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT: "50",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS: "20000",
      IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS: "600",
    });
    expect(env.organizationDocument.repair).toEqual({
      enabled: true,
      intervalMs: 45_000,
      limit: 50,
      deadlineMs: 20_000,
    });
    expect(env.organizationDocument.repairStaleSeconds).toBe(600);
    expect(env.userDocument.repair).toEqual({ enabled: false, intervalMs: 60_000, limit: 500, deadlineMs: 30_000 });
    expect(env.userDocument.repairStaleSeconds).toBe(300);
  });

  test.each(["USER_DOCUMENT", "ORGANIZATION_DOCUMENT"])(
    "rejects a %s repair deadline beyond its own interval",
    (document) => {
      const intervalKey = `IAM_WORKER_${document}_REPAIR_INTERVAL_MS`;
      const deadlineKey = `IAM_WORKER_${document}_REPAIR_DEADLINE_MS`;
      expect(() => parseWorkerEnv({ ...validEnv(), [intervalKey]: "12345", [deadlineKey]: "12346" })).toThrow(
        new Error(
          `Invalid Worker configuration: ${deadlineKey} must not exceed the repair interval (REPAIR_INTERVAL_MS)`,
        ),
      );
    },
  );

  test.each([
    ["IAM_WORKER_HTTP_PORT", "3e4"],
    ["IAM_WORKER_USER_DOCUMENT_CONCURRENCY", "0x4"],
    ["IAM_WORKER_USER_DOCUMENT_REBUILD_BATCH_SIZE", "25.0"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_CONCURRENCY", "8workers"],
  ])("rejects non-decimal integer text for %s", (key, value) => {
    expect(() => parseWorkerEnv({ ...validEnv(), [key]: value })).toThrow(
      new Error(`Invalid Worker configuration: ${key} must be a decimal integer within the safe integer range`),
    );
  });

  test.each([
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS", "0"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS", "2147483648"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT", "0"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT", "9007199254740992"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS", "0"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS", "300001"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_INTERVAL_MS", "-1"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_LIMIT", "1.5"],
    ["IAM_WORKER_USER_DOCUMENT_REPAIR_DEADLINE_MS", "invalid"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS", "0"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS", "2147483648"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT", "0"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT", "9007199254740992"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS", "0"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS", "300001"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_INTERVAL_MS", "-1"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_LIMIT", "1.5"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_DEADLINE_MS", "invalid"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS", "0"],
    ["IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_STALE_SECONDS", "86401"],
  ])("rejects invalid document repair configuration %s=%s", (key, value) => {
    expect(() => parseWorkerEnv({ ...validEnv(), [key]: value })).toThrow();
  });

  test("requires dashboard credentials in production", () => {
    expect(() =>
      parseWorkerEnv({
        ...validEnv(),
        NODE_ENV: "production",
        IAM_WORKER_BULL_BOARD_ENABLED: "true",
      }),
    ).toThrow(/IAM_WORKER_BULL_BOARD_USERNAME is required.*IAM_WORKER_BULL_BOARD_PASSWORD is required/u);

    expect(
      parseWorkerEnv({
        ...validEnv(),
        NODE_ENV: "production",
        IAM_WORKER_BULL_BOARD_ENABLED: "true",
        IAM_WORKER_BULL_BOARD_USERNAME: "ops",
        IAM_WORKER_BULL_BOARD_PASSWORD: "secret",
      }).dashboard,
    ).toMatchObject({
      username: "ops",
      password: "secret",
    });
  });
});

test("Worker test Redis URL is required even when the runtime URL is configured", () => {
  expect(() => requireDedicatedRedisTestUrl({ environment: validEnv() })).toThrow("IAM_TEST_REDIS_URL is required");
});

test("Worker test Redis URL cannot select the runtime database with different credentials or omitted defaults", () => {
  expect(() =>
    requireDedicatedRedisTestUrl({
      environment: {
        IAM_TEST_REDIS_URL: "redis://test-user:test-secret@LOCALHOST/0",
        IAM_WORKER_REDIS_URL: "redis://runtime-user:runtime-secret@localhost:6379",
      },
    }),
  ).toThrow("must not identify the same Redis database as IAM_WORKER_REDIS_URL");
});

test("Worker test Redis URL retains a distinct database and its complete credentials", () => {
  const testUrl = "redis://test-user:p%40ss%3Aword@[::1]:6379/1";
  expect(
    requireDedicatedRedisTestUrl({
      environment: {
        IAM_TEST_REDIS_URL: testUrl,
        IAM_WORKER_REDIS_URL: "redis://runtime-user:runtime-secret@[::1]:6379/0",
      },
    }),
  ).toBe(testUrl);
});

test("enables the employment sweep by default and accepts BullMQ overrides", () => {
  expect(parseWorkerEnv(validEnv())).toMatchObject({ employmentSweepEnabled: true, bullMqLockDurationMs: 30_000 });

  const env = parseWorkerEnv({
    ...validEnv(),
    IAM_WORKER_EMPLOYMENT_SWEEP_ENABLED: "false",
    IAM_WORKER_BULLMQ_LOCK_DURATION_MS: "12000",
    IAM_WORKER_JOB_ATTEMPTS: "6",
    IAM_WORKER_JOB_BACKOFF_DELAY_MS: "250",
    IAM_WORKER_JOB_REMOVE_ON_COMPLETE: "0",
    IAM_WORKER_JOB_REMOVE_ON_FAIL: "200",
  });
  expect(env).toMatchObject({
    employmentSweepEnabled: false,
    bullMqLockDurationMs: 12_000,
    jobOptions: {
      attempts: 6,
      backoff: { type: "exponential", delay: 250 },
      removeOnComplete: 0,
      removeOnFail: 200,
    },
  });
});

test("back-channel logout keeps signing keys optional and private network access disabled by default", () => {
  const env = parseWorkerEnv(validEnv());
  expect(env.oidc.currentJwkJson).toBeUndefined();
  expect(env.oidc.previousJwkJson).toBeUndefined();
  expect(env.backchannelLogout).toEqual({
    pollIntervalMs: 1000,
    requestTimeoutMs: 5000,
    allowPrivateNetworks: false,
    allowLoopback: false,
  });
  const configured = parseWorkerEnv({
    ...validEnv(),
    IAM_WORKER_OIDC_CURRENT_JWK_JSON: " current ",
    IAM_WORKER_OIDC_PREVIOUS_JWK_JSON: "previous",
    IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS: "50",
    IAM_WORKER_BACKCHANNEL_LOGOUT_REQUEST_TIMEOUT_MS: "2000",
    IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_PRIVATE_NETWORKS: "true",
    IAM_WORKER_BACKCHANNEL_LOGOUT_ALLOW_LOOPBACK: "true",
  });
  expect(configured.oidc).toEqual({ currentJwkJson: "current", previousJwkJson: "previous" });
  expect(configured.backchannelLogout).toEqual({
    pollIntervalMs: 50,
    requestTimeoutMs: 2000,
    allowPrivateNetworks: true,
    allowLoopback: true,
  });
  for (const key of [
    "IAM_WORKER_BACKCHANNEL_LOGOUT_POLL_INTERVAL_MS",
    "IAM_WORKER_BACKCHANNEL_LOGOUT_REQUEST_TIMEOUT_MS",
  ]) {
    expect(() => parseWorkerEnv({ ...validEnv(), [key]: "0" })).toThrow(key);
  }
});

test.each(["all", "oidc-backchannel-logout", "user-document,oidc-backchannel-logout"])(
  "validates both OIDC keys for %s",
  (selection) => {
    const raw = { ...validEnv(), IAM_WORKER_ENABLED_MODULES: selection };
    expect(() => parseWorkerEnv(raw)).toThrow("IAM_WORKER_OIDC_CURRENT_JWK_JSON");
    expect(() => parseWorkerEnv({ ...raw, IAM_WORKER_OIDC_CURRENT_JWK_JSON: "private-invalid" })).toThrow(
      "IAM_WORKER_OIDC_CURRENT_JWK_JSON",
    );
    const jwk = {
      ...generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ format: "jwk" }),
      kid: "signing-key",
      alg: "RS256",
    };
    const keys = { ...raw, IAM_WORKER_OIDC_CURRENT_JWK_JSON: JSON.stringify(jwk) };
    expect(parseWorkerEnv(keys).oidc.currentJwkJson).toBe(keys.IAM_WORKER_OIDC_CURRENT_JWK_JSON);
    for (const previous of ["bad", JSON.stringify(jwk)])
      expect(() => parseWorkerEnv({ ...keys, IAM_WORKER_OIDC_PREVIOUS_JWK_JSON: previous })).toThrow(
        "IAM_WORKER_OIDC_PREVIOUS_JWK_JSON",
      );
  },
);
test.each(["none", "user-document", "organization-document"])("does not require keys for %s", (selection) => {
  expect(parseWorkerEnv({ ...validEnv(), IAM_WORKER_ENABLED_MODULES: selection }).oidc.currentJwkJson).toBeUndefined();
});
