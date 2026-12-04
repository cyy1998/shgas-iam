import { expect, test } from "bun:test";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import {
  captureProcessOutput,
  createProcessSmokeEnvironment,
  PROCESS_SMOKE_TEST_TIMEOUT_MS,
  spawnOwnedProcessTree,
  withReadyProcess,
} from "@iam/test-support/process-smoke-harness";

const workspace = fileURLToPath(new URL("../../../", import.meta.url));
const entryOptions = {
  label: "integration-api entry",
  temporaryDirectoryPrefix: "iam-integration-api-entry-",
  hostname: "127.0.0.1",
};

function entryEnvironment(port: number, databaseUrl: string): NodeJS.ProcessEnv {
  return {
    NODE_ENV: "production",
    IAM_INTEGRATION_API_PORT: String(port),
    IAM_INTEGRATION_API_DATABASE_URL: databaseUrl,
    IAM_INTEGRATION_API_REDIS_URL: requireDedicatedRedisTestUrl(),
    IAM_INTEGRATION_API_SMS_URL: "https://sms.example.test/send",
    IAM_INTEGRATION_API_SMS_SIGNATURE_KEY: "smoke-test-key",
  };
}

function readinessEvidence({ port }: { port: number }) {
  return `server: http://localhost:${port}`;
}

async function readProbes(origin: string, signal: AbortSignal) {
  const health = await fetch(`${origin}/health`, { signal });
  const ready = await fetch(`${origin}/ready`, { signal });
  return {
    health: { status: health.status, body: await health.json() },
    ready: { status: ready.status, body: await ready.json() },
  };
}

test(
  "starts with only integration service configuration and shuts down on SIGTERM",
  async () => {
    const pg = await createDrizzlePostgresTestHarness();
    let capture: ReturnType<typeof captureProcessOutput> | undefined;
    try {
      const result = await withReadyProcess({
        ...entryOptions,
        start(context) {
          const child = spawnOwnedProcessTree({
            executable: process.execPath,
            args: ["--no-env-file", "run", "src/entry/integration.ts"],
            cwd: workspace,
            env: createProcessSmokeEnvironment({
              source: process.env,
              temporaryDirectory: context.temporaryDirectory,
              overrides: entryEnvironment(context.port, pg.databaseUrl),
            }),
          });
          capture = captureProcessOutput(child);
          return child;
        },
        childReadinessEvidence: readinessEvidence,
        async probe({ hostname, port }, signal) {
          const origin = `http://${hostname}:${port}`;
          const probes = await readProbes(origin, signal);
          if (probes.health.status === 503) return undefined;
          return probes.ready.status === 200 ? probes : undefined;
        },
      });
      expect(result).toEqual({
        health: { status: 200, body: { status: "ok" } },
        ready: { status: 200, body: { status: "ok" } },
      });
      const remaining = await pg.sql`
      SELECT application_name FROM pg_stat_activity
      WHERE datname = current_database() AND application_name LIKE 'iam-integration-api%'
    `;
      expect(remaining).toHaveLength(0);
      const logs = capture?.();
      expect(logs).toContain('"sourceApp":"integration-api"');
      expect(logs).toContain('"event":"integration.api.stopped"');
    } finally {
      await pg.close();
    }
  },
  PROCESS_SMOKE_TEST_TIMEOUT_MS,
);
