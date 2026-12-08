import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import {
  createExclusiveRedisTestHarness,
  createTestResourceCleanupStack,
  parseDedicatedRedisTestUrl,
  requireExternalTestUrl,
  resetRedisTestDatabase,
  runWithOwnedTestResources,
  waitForCondition,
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

  const failure = await captureRejection(resources.close());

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

  const failure = await captureRejection(resources.cleanupAfterFailure(initializationFailure));

  expect(stopped).toEqual(["Redis", "database"]);
  expect(failure).toBeInstanceOf(AggregateError);
  expect((failure as AggregateError).cause).toBe(initializationFailure);
  expect((failure as AggregateError).errors).toEqual([initializationFailure, cleanupFailure]);
});

test("attempts every executor stop, preserves stop errors and refuses to reset an uncertain DB", async () => {
  const firstFailure = new Error("connection did not stop");
  const secondFailure = new Error("consumer did not stop");
  const events: string[] = [];
  const caught = await captureRejection(
    resetRedisTestDatabase(
      [
        () => {
          events.push("connection stop");
          throw firstFailure;
        },
        () => {
          events.push("other stop");
        },
        () => {
          events.push("consumer stop");
          throw secondFailure;
        },
      ],
      () => {
        events.push("resolve reset URL");
        throw new Error("Redis reset URL should not be resolved");
      },
    ),
  );
  expect(events).toEqual(["consumer stop", "other stop", "connection stop"]);
  expect(caught instanceof AggregateError ? caught.errors : []).toEqual([secondFailure, firstFailure]);
});

test("preserves the body failure while attempting every owned resource cleanup", async () => {
  const bodyFailure = new Error("body failed");
  const firstCleanupFailure = new Error("first cleanup failed");
  const thirdCleanupFailure = new Error("third cleanup failed");
  const attempted: string[] = [];
  const caught = await captureRejection(
    runWithOwnedTestResources(async ({ registerCleanup }) => {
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
    }),
  );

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

test("accepts redis and rediss URLs with TLS and rejects unsupported protocols", () => {
  const name = "IAM_TEST_REDIS_URL";
  const httpMessage = captureErrorMessage(() =>
    parseDedicatedRedisTestUrl({ name, value: "http://localhost:6380/12" }),
  );

  expect({
    httpMessage,
    rediss: parseDedicatedRedisTestUrl({
      name,
      value: "rediss://localhost:6380/12",
    }),
    redis: parseDedicatedRedisTestUrl({
      name,
      value: "redis://:password@redis.test:6380/12",
    }),
  }).toEqual({
    httpMessage: `${name} must use redis:// or rediss://`,
    rediss: {
      db: 12,
      host: "localhost",
      password: undefined,
      port: 6380,
      tls: true,
    },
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

test("requires an explicit URL for external test resources", () => {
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

  expect({ missing, value }).toEqual({
    missing: `${name} is required for ${lane}; provide dedicated disposable test resources`,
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

test("rechecks an asynchronous condition and reports the configured timeout", async () => {
  let attempts = 0;
  await waitForCondition(async () => ++attempts === 3, { intervalMs: 1 });
  expect(attempts).toBe(3);

  const failure = await captureRejection(waitForCondition(() => false, { timeoutMs: 0, description: "fixture" }));
  expect(failure).toEqual(new Error("Timed out after 0ms waiting for fixture"));
});
