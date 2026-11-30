import { expect, test } from "bun:test";
import {
  createExclusiveRedisTestHarness,
  createTestResourceCleanupStack,
  parseDedicatedRedisTestUrl,
  requireDedicatedPostgresTestUrl,
  requireExternalTestUrl,
  resetExclusiveRedisTestDatabase,
  runWithOwnedTestResources,
} from "@iam/test-support/external-test-resources";

test("closes dependencies in reverse registration order without repeating cleanup", async () => {
  const resources = createTestResourceCleanupStack();
  const stopped: string[] = [];
  resources.registerCleanup(() => stopped.push("database"));
  resources.registerCleanup(async () => {
    await Promise.resolve();
    stopped.push("runtime");
  });
  resources.registerCleanup(() => stopped.push("HTTP server"));

  await Promise.all([resources.close(), resources.close()]);

  expect(stopped).toEqual(["HTTP server", "runtime", "database"]);
});

test("attempts all cleanups and reports failures in cleanup order", async () => {
  const resources = createTestResourceCleanupStack();
  const databaseFailure = new Error("database close failed");
  const serverFailure = new Error("HTTP server close failed");
  resources.registerCleanup(() => {
    throw databaseFailure;
  });
  resources.registerCleanup(async () => {
    throw serverFailure;
  });

  let failure: unknown;
  try {
    await resources.close();
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).errors).toEqual([serverFailure, databaseFailure]);
});

test("cleans up partial initialization and reports the original failure as the cause", async () => {
  const resources = createTestResourceCleanupStack();
  const initializationFailure = new Error("runtime initialization failed");
  const cleanupFailure = new Error("Redis close failed");
  const stopped: string[] = [];
  resources.registerCleanup(() => stopped.push("database"));
  resources.registerCleanup(() => {
    stopped.push("Redis");
    throw cleanupFailure;
  });

  let failure: unknown;
  try {
    await resources.cleanupAfterFailure(initializationFailure);
  } catch (error) {
    failure = error;
  }

  expect(stopped).toEqual(["Redis", "database"]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).cause).toBe(initializationFailure);
  expect((failure as AggregateError).errors).toEqual([initializationFailure, cleanupFailure]);
});

test("resets the exclusive Redis DB after all executors have stopped in reverse order", async () => {
  const events: string[] = [];
  const keys = new Set(["case-data", "unexpired-lock"]);
  await resetExclusiveRedisTestDatabase({
    redis: {
      async flushdb() {
        events.push("reset");
        keys.clear();
        return "OK";
      },
    },
    stopExecutors: [
      async () => {
        events.push("connection stopped");
      },
      async () => {
        events.push("consumer stopped");
      },
    ],
  });
  expect({ events, keys: [...keys] }).toEqual({
    events: ["consumer stopped", "connection stopped", "reset"],
    keys: [],
  });
});

test("attempts every executor stop, preserves stop errors and refuses to reset an uncertain DB", async () => {
  const firstFailure = new Error("connection did not stop");
  const secondFailure = new Error("consumer did not stop");
  const events: string[] = [];
  let caught: unknown;
  try {
    await resetExclusiveRedisTestDatabase({
      redis: {
        async flushdb() {
          events.push("reset");
          return "OK";
        },
      },
      stopExecutors: [
        async () => {
          events.push("connection stop");
          throw firstFailure;
        },
        async () => {
          events.push("other stop");
        },
        async () => {
          events.push("consumer stop");
          throw secondFailure;
        },
      ],
    });
  } catch (error) {
    caught = error;
  }
  expect(events).toEqual(["consumer stop", "other stop", "connection stop"]);
  expect(caught instanceof AggregateError ? caught.errors : []).toEqual([secondFailure, firstFailure]);
});

test("preserves the body failure while attempting every owned resource cleanup", async () => {
  const bodyFailure = new Error("body failed");
  const firstCleanupFailure = new Error("first cleanup failed");
  const thirdCleanupFailure = new Error("third cleanup failed");
  const attempted: string[] = [];
  let caught: unknown;

  try {
    await runWithOwnedTestResources(async ({ registerCleanup }) => {
      registerCleanup(async () => {
        attempted.push("first");
        throw firstCleanupFailure;
      });
      registerCleanup(async () => {
        attempted.push("second");
      });
      registerCleanup(async () => {
        attempted.push("third");
        throw thirdCleanupFailure;
      });
      throw bodyFailure;
    });
  } catch (error) {
    caught = error;
  }

  expect({
    attempted,
    errors: caught instanceof AggregateError ? caught.errors : [],
    isAggregate: caught instanceof AggregateError,
  }).toEqual({
    attempted: ["third", "second", "first"],
    errors: [bodyFailure, thirdCleanupFailure, firstCleanupFailure],
    isAggregate: true,
  });
});

test("rejects rediss when the production Redis configuration cannot carry TLS", () => {
  const name = "IAM_TEST_REDIS_URL";
  let redissFailure: unknown;
  try {
    parseDedicatedRedisTestUrl({
      name,
      value: "rediss://localhost:6380/12",
    });
  } catch (error) {
    redissFailure = error;
  }

  expect({
    redissMessage: redissFailure instanceof Error ? redissFailure.message : null,
    redis: parseDedicatedRedisTestUrl({
      name,
      value: "redis://:password@redis.test:6380/12",
    }),
  }).toEqual({
    redissMessage: `${name} must use redis://; TLS is not supported`,
    redis: {
      db: 12,
      host: "redis.test",
      password: "password",
      port: 6380,
    },
  });
});

test("test Redis URLs preserve ACL identities and reject options that override connection policy", () => {
  const name = "IAM_TEST_REDIS_URL";
  expect(parseDedicatedRedisTestUrl({ name, value: "redis://user%40test:p%40ss@[::1]:6380/12" })).toEqual({
    host: "::1",
    port: 6380,
    db: 12,
    username: "user@test",
    password: "p@ss",
  });
  const failure = captureErrorMessage(() =>
    parseDedicatedRedisTestUrl({ name, value: "redis://secret-user:secret-password@redis.test/0?connectTimeout=0" }),
  );
  expect(failure).toContain(name);
  expect(failure).not.toContain("secret-user");
  expect(failure).not.toContain("secret-password");
});

test("requires a dedicated PostgreSQL URL without falling back to a runtime database", () => {
  const name = "IAM_TEST_POSTGRES_URL";
  const lane = "the explicit example external lane";
  const missing = captureErrorMessage(() =>
    requireExternalTestUrl({
      environment: {},
      lane,
      name,
    }),
  );
  const value = requireExternalTestUrl({
    environment: { [name]: "postgres://test@db.test/iam_test" },
    lane,
    name,
  });
  const runtimeIdentity = captureErrorMessage(() =>
    requireDedicatedPostgresTestUrl({
      forbidden: [
        {
          name: "IAM_EXAMPLE_DATABASE_URL",
          value: "postgresql://runtime-secret@db.test:5432/iam_test",
        },
      ],
      name,
      value: "postgres://test-secret@DB.TEST/iam_test",
    }),
  );

  expect({ missing, runtimeIdentity, value }).toEqual({
    missing: `${name} is required for ${lane}; provide dedicated disposable test resources`,
    runtimeIdentity: `${name} must not identify the same database as IAM_EXAMPLE_DATABASE_URL`,
    value: "postgres://test@db.test/iam_test",
  });
});

function captureErrorMessage(operation: () => unknown) {
  try {
    operation();
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test("requires the dedicated Redis test URL even when runtime configuration is present", () => {
  const name = "IAM_TEST_REDIS_URL";
  const failure = captureErrorMessage(() =>
    createExclusiveRedisTestHarness({
      environment: {
        REDIS_URL: "redis://127.0.0.1:1/0",
        IAM_EXAMPLE_REDIS_URL: "redis://127.0.0.1:1/0",
        IAM_EXAMPLE_REDIS_HOST: "127.0.0.1",
        IAM_EXAMPLE_REDIS_PORT: "1",
        IAM_EXAMPLE_REDIS_DB: "0",
      },
      name,
    }),
  );
  expect(failure).toContain(name);
});
