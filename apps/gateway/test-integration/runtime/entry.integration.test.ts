import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import {
  createProcessSmokeEnvironment,
  runCommand,
  spawnOwnedProcessTree,
  withOwnedTemporaryDirectory,
} from "@iam/test-support/process-smoke-harness";

const packageRoot = fileURLToPath(new URL("../../", import.meta.url));
const entryOptions = { label: "Gateway entry", temporaryDirectoryPrefix: "iam-gateway-entry-" };

test("the Gateway process reports invalid configuration without logging credentials", async () => {
  const privateMarker = "synthetic-private-gateway-password";
  const { output } = await withOwnedTemporaryDirectory({
    prefix: entryOptions.temporaryDirectoryPrefix,
    run: (temporaryDirectory) =>
      runCommand({
        label: "Gateway entry with invalid configuration",
        expectedExitCode: 1,
        start: () =>
          spawnOwnedProcessTree({
            executable: process.execPath,
            args: ["--no-env-file", "run", "src/main.ts"],
            cwd: packageRoot,
            env: createProcessSmokeEnvironment({
              source: process.env,
              temporaryDirectory,
              overrides: {
                IAM_GATEWAY_ENV: "test",
                IAM_GATEWAY_DATABASE_URL: `mysql://gateway:${privateMarker}@postgres/iam`,
                IAM_GATEWAY_APISIX_ADMIN_URL: "http://apisix:9180/apisix/admin",
                IAM_GATEWAY_APISIX_ADMIN_KEY: "synthetic-admin-key",
              },
            }),
          }),
      }),
  });
  expect(output).toContain('"event":"gateway_startup_failed"');
  expect(output).toContain("IAM_GATEWAY_DATABASE_URL must be a PostgreSQL URL");
  expect(output).not.toContain(privateMarker);
}, 30_000);
