import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { requireDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";
import {
  createProcessSmokeEnvironment,
  runCommand,
  spawnOwnedProcessTree,
  withOwnedTemporaryDirectory,
  withReadyProcess,
} from "@iam/test-support/process-smoke-harness";

const getDatabase = useDrizzlePostgresTestHarness({ client: { max: 4 } });
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

test("Worker starts its consumer, reports readiness and shuts down", async () => {
  const result = await withReadyProcess({
    label: "Worker entry",
    temporaryDirectoryPrefix: "iam-worker-entry-",
    start(context) {
      return spawnOwnedProcessTree({
        executable: process.execPath,
        args: ["--no-env-file", "run", "src/index.ts"],
        cwd: packageRoot,
        env: createProcessSmokeEnvironment({
          source: process.env,
          temporaryDirectory: context.temporaryDirectory,
          overrides: {
            NODE_ENV: "test",
            IAM_WORKER_DATABASE_URL: getDatabase().databaseUrl,
            IAM_WORKER_REDIS_URL: requireDedicatedRedisTestUrl(),
            IAM_WORKER_ENABLED_MODULES: "organization-document",
            IAM_WORKER_HTTP_ENABLED: "true",
            IAM_WORKER_HTTP_HOSTNAME: context.hostname,
            IAM_WORKER_HTTP_PORT: String(context.port),
            IAM_WORKER_BULL_BOARD_ENABLED: "false",
            IAM_WORKER_ORGANIZATION_DOCUMENT_REPAIR_ENABLED: "false",
            IAM_WORKER_LOG_FORMAT: "json",
          },
        }),
      });
    },
    childReadinessEvidence: "worker started",
    async probe({ hostname, port }, signal) {
      const response = await fetch(`http://${hostname}:${port}/healthz`, { signal, headers: { Connection: "close" } });
      const body = await response.json();
      return response.ok ? body : undefined;
    },
  });
  expect(result).toMatchObject({
    ok: true,
    enabledModules: ["organization-document"],
    modulesStarted: true,
    dependencies: { db: "ok", redis: "ok" },
  });
}, 30_000);

test("the private Worker repair entry reports the invalid configuration field without logging input", async () => {
  const privateMarker = "SyntheticPrivateRepairMarker";
  const { output } = await withOwnedTemporaryDirectory({
    prefix: "iam-worker-repair-entry-",
    run: (temporaryDirectory) =>
      runCommand({
        label: "Worker repair entry with invalid configuration",
        expectedExitCode: 1,
        start: () =>
          spawnOwnedProcessTree({
            executable: process.execPath,
            args: ["--no-env-file", "run", "src/index.ts", "--internal-document-repair"],
            cwd: packageRoot,
            env: createProcessSmokeEnvironment({
              source: process.env,
              temporaryDirectory,
              overrides: { IAM_WORKER_DOCUMENT_REPAIR_INPUT: `{"password":${privateMarker}}` },
            }),
          }),
      }),
  });
  expect(output).toContain("IAM_WORKER_DOCUMENT_REPAIR_INPUT must be valid JSON");
  expect(output).not.toContain(privateMarker);
}, 30_000);
