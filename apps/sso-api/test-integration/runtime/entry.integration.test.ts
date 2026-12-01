import { expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { requireExternalTestUrl } from "@iam/test-support/external-test-resources";
import {
  runCommand,
  spawnOwnedProcessTree,
  withOwnedTemporaryDirectory,
  withReadyProcess,
} from "@iam/test-support/process-smoke-harness";
import { signingKeys } from "../../src/testing/oidc-signing.fixture";
import { createEntryEnvironment } from "../support/api-env.fixture";

const getDatabase = useDrizzlePostgresTestHarness();
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

function runInvalidSsoEntry(overrides: NodeJS.ProcessEnv) {
  return withOwnedTemporaryDirectory({
    prefix: "iam-sso-api-invalid-jwk-",
    run: (temporaryDirectory) =>
      runCommand({
        label: "SSO API entry with invalid signing configuration",
        expectedExitCode: 1,
        start: () =>
          spawnOwnedProcessTree({
            executable: process.execPath,
            args: ["--no-env-file", "run", "src/index.ts"],
            cwd: packageRoot,
            env: createEntryEnvironment({ hostname: "127.0.0.1", port: 1, temporaryDirectory }, overrides),
          }),
      }),
  });
}

test("SSO API starts with protocol settings, verifies storage and shuts down", async () => {
  const result = await withReadyProcess({
    label: "SSO API entry",
    temporaryDirectoryPrefix: "iam-sso-api-entry-",
    start(context) {
      return spawnOwnedProcessTree({
        executable: process.execPath,
        args: ["--no-env-file", "run", "src/index.ts"],
        cwd: packageRoot,
        env: createEntryEnvironment(context, {
          IAM_SSO_API_DATABASE_URL: getDatabase().databaseUrl,
          IAM_SSO_API_REDIS_URL: requireExternalTestUrl({
            environment: process.env,
            lane: "SSO API entry",
            name: "IAM_TEST_REDIS_URL",
          }),
        }),
      });
    },
    childReadinessEvidence: ({ port }) => `server: http://localhost:${port}`,
    async probe({ hostname, port }, signal) {
      const response = await fetch(`http://${hostname}:${port}/ready`, { signal, headers: { Connection: "close" } });
      const body = await response.json();
      return response.ok ? body : undefined;
    },
  });
  expect(result).toEqual({ status: "ok" });
}, 30_000);

test.each(["CURRENT", "PREVIOUS"])(
  "SSO API identifies the malformed %s signing key without logging its contents",
  async (slot) => {
    const field = `IAM_SSO_API_OIDC_${slot}_JWK_JSON`;
    const privateMarker = "SyntheticPrivateJwkMarker";
    const { output } = await runInvalidSsoEntry({ [field]: `{"d":${privateMarker}}` });
    expect(output).toContain(`Invalid SSO API configuration: ${field} must be a valid RSA private signing JWK`);
    expect(output).not.toContain(privateMarker);
  },
  30_000,
);

test("SSO API identifies a duplicate kid as a previous signing key configuration error", async () => {
  const kid = "synthetic-duplicate-kid";
  const jwk = signingKeys(kid);
  const { output } = await runInvalidSsoEntry({
    IAM_SSO_API_OIDC_CURRENT_JWK_JSON: jwk,
    IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON: jwk,
  });
  expect(output).toContain(
    "Invalid SSO API configuration: IAM_SSO_API_OIDC_PREVIOUS_JWK_JSON must have a different kid from the current signing key",
  );
  expect(output).not.toContain(kid);
}, 30_000);
