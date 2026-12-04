import { expect, test } from "bun:test";
import { once } from "node:events";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { requireDedicatedRedisTestUrl, resetRedisTestDatabase } from "@iam/test-support/external-test-resources";
import type { ProcessContext } from "@iam/test-support/process-smoke-harness";
import {
  createProcessSmokeEnvironment,
  PROCESS_SMOKE_TEST_TIMEOUT_MS,
  runCommand,
  spawnOwnedProcessTree,
  withOwnedTemporaryDirectory,
  withReadyProcess,
} from "@iam/test-support/process-smoke-harness";

const adminApiRoot = fileURLToPath(new URL("../../../", import.meta.url));
const entryOptions = {
  label: "Admin API entry",
  temporaryDirectoryPrefix: "iam-admin-api-entry-smoke-",
  hostname: "localhost",
};

function entryOrigin(context: ProcessContext) {
  return `http://${context.hostname}:${context.port}`;
}

function createEntryEnvironment(context: ProcessContext, nodeEnv: "development" | "production") {
  return createProcessSmokeEnvironment({
    source: process.env,
    temporaryDirectory: context.temporaryDirectory,
    overrides: {
      NODE_ENV: nodeEnv,
      IAM_ADMIN_API_DATABASE_URL: "postgresql://iam:password@127.0.0.1:1/iam",
      IAM_ADMIN_API_PASSWORD_HASH_ROUNDS: "4",
      IAM_ADMIN_API_PORT: String(context.port),
      IAM_ADMIN_API_REDIS_URL: "redis://127.0.0.1:1/15",
      IAM_ADMIN_API_LOG_LEVEL: "info",
      IAM_ADMIN_API_LOG_FORMAT: "json",
      IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: `sess:admin-api-entry-smoke:${context.port}:`,
      FORCE_COLOR: "0",
      NO_COLOR: "1",
      NO_PROXY: "127.0.0.1,localhost",
      no_proxy: "127.0.0.1,localhost",
    },
  });
}

test(
  "Admin API binds its Bun listener and exits on SIGTERM",
  async () => {
    const result = await withReadyProcess({
      ...entryOptions,
      start: (context) =>
        spawnOwnedProcessTree({
          executable: process.execPath,
          args: ["--no-env-file", "run", "src/entry/admin.ts"],
          cwd: adminApiRoot,
          env: createEntryEnvironment(context, "production"),
        }),
      childReadinessEvidence: (context) => `server: ${entryOrigin(context)}`,
      async probe(context, signal) {
        const response = await fetch(`${entryOrigin(context)}/ready`, { signal });
        await response.body?.cancel();
        return response.status;
      },
      async stop(child) {
        const exited = once(child, "exit", { signal: AbortSignal.timeout(5000) });
        child.kill("SIGTERM");
        const [code, signal] = await exited;
        expect(code).toBe(0);
        expect(signal).toBeNull();
      },
    });
    expect(result).toBe(503);
  },
  PROCESS_SMOKE_TEST_TIMEOUT_MS,
);

test(
  "Admin API compositions connect to their configured PostgreSQL and Redis and close independently",
  async () => {
    const redisUrl = requireDedicatedRedisTestUrl();
    const pg = await createDrizzlePostgresTestHarness();
    try {
      const result = await withOwnedTemporaryDirectory({
        prefix: entryOptions.temporaryDirectoryPrefix,
        run: (temporaryDirectory) =>
          runCommand({
            label: "Admin API composition resource lifecycle",
            start: () =>
              spawnOwnedProcessTree({
                executable: process.execPath,
                cwd: adminApiRoot,
                env: createProcessSmokeEnvironment({
                  source: process.env,
                  temporaryDirectory,
                  overrides: {
                    IAM_ADMIN_API_DATABASE_URL: "postgresql://iam:password@127.0.0.1:1/iam",
                    IAM_ADMIN_API_REDIS_URL: "redis://127.0.0.1:1/15",
                    IAM_ADMIN_API_LOG_LEVEL: "silent",
                    IAM_TEST_REDIS_URL: redisUrl,
                    IAM_TEST_COMPOSITION_DATABASE_URL: pg.databaseUrl,
                  },
                }),
                args: [
                  "--no-env-file",
                  "--eval",
                  `
                  import assert from "node:assert/strict";
                  import { once } from "node:events";
                  import { relations } from "@backend/platform/db/relations";
                  import { drizzle } from "drizzle-orm/postgres-js";
                  import postgres from "postgres";
                  import { createAdminApiComposition } from "./src/surfaces/admin/bootstrap";
                  import { readAdminApiEnv } from "./src/surfaces/admin/env";

                  const env = readAdminApiEnv({
                    ...process.env,
                    IAM_ADMIN_API_REDIS_URL: process.env.IAM_TEST_REDIS_URL,
                    IAM_ADMIN_API_DATABASE_URL: process.env.IAM_TEST_COMPOSITION_DATABASE_URL,
                  });
                  const first = await createAdminApiComposition({ env });
                  try {
                    const second = await createAdminApiComposition({ env });
                    try {
                      const firstUser = await first.repositories.user.getAnyUserByUsername("missing");
                      assert.equal(firstUser, null);
                      await second.repositories.user.getAnyUserByUsername("missing");
                      assert.equal(first.runtime.redis.options.port, env.redis.port);
                      const firstPong = await first.runtime.redis.ping();
                      assert.equal(firstPong, "PONG");
                      const ended = once(first.runtime.redis, "end");
                      await first.close();
                      await ended;
                      const secondPong = await second.runtime.redis.ping();
                      assert.equal(secondPong, "PONG");
                      const secondUser = await second.repositories.user.getAnyUserByUsername("missing");
                      assert.equal(secondUser, null);
                      const closedError = await first.repositories.user.getAnyUserByUsername("missing").catch(error => error);
                      assert.equal(closedError?.cause?.code ?? closedError?.code, "CONNECTION_ENDED");
                    } finally {
                      await second.close();
                    }
                  } finally {
                    await first.close();
                  }

                  const client = postgres(env.databaseUrl);
                  try {
                    const db = drizzle({ client, relations });
                    const expectedError = new Error("injected database insert");
                    db.insert = () => { throw expectedError; };
                    const injected = await createAdminApiComposition({
                      env: { ...env, databaseUrl: process.env.IAM_ADMIN_API_DATABASE_URL },
                      db,
                    });
                    try {
                      const error = await injected.session.subjectAccessLifecycle.run({
                        subjectIdentifier: "missing",
                        disposition: "disabled",
                        mutate: () => { throw new Error("unexpected mutation"); },
                      }).catch(error => error);
                      assert.equal(error, expectedError);
                      const user = await injected.repositories.user.getAnyUserByUsername("missing");
                      assert.equal(user, null);
                    } finally {
                      await injected.close();
                    }
                    const rows = await client.unsafe("select 1 as ready");
                    assert.equal(rows[0].ready, 1);
                  } finally {
                    await client.end({ timeout: 5 });
                  }
                `,
                ],
              }),
          }),
      });
      expect(result.exitCode).toBe(0);
    } finally {
      try {
        await resetRedisTestDatabase([]);
      } finally {
        await pg.close();
      }
    }
  },
  PROCESS_SMOKE_TEST_TIMEOUT_MS,
);
