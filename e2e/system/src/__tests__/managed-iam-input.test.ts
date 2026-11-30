import { expect, test } from "bun:test";
import { readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { withOwnedTemporaryDirectory } from "@iam/test-support/process-smoke-harness";
import { runOwnedCommand } from "../../../../scripts/owned-command.ts";
import { managedIamFailure, parseManagedIamInput } from "../journeys/managed-iam-input";

function fixture() {
  return {
    environment: "shrq-srv-test" as const,
    origin: "http://managed-iam.example.invalid",
    database: "iam_shrq_srv_test",
    databaseUrl: "postgresql://controlled:DUMMY_PG@127.0.0.1:23033/iam_shrq_srv_test",
    admin: { username: "controlled", password: "DUMMY_LOGIN" },
    redis: { host: "127.0.0.1", port: 18034, db: 1, password: "DUMMY_REDIS" },
  };
}

test("managed IAM binds the formal identity to its exact environment database and declared Redis space", () => {
  const value = fixture();
  expect(parseManagedIamInput(value)).toEqual(value);
  for (const altered of [
    { ...value, environment: "local-srv-dev" },
    { ...value, database: "dolphinscheduler" },
    { ...value, databaseUrl: "postgresql://controlled:DUMMY_PG@127.0.0.1:23033/postgres" },
    { ...value, redis: { ...value.redis, db: 16 } },
    { ...value, origin: "http://controlled:DUMMY_LOGIN@example.invalid" },
  ]) {
    expect(() => parseManagedIamInput(altered)).toThrow("托管 IAM 输入必须对应");
  }
});

test("managed browser failures retain native reasons while removing private inputs and callback grants", () => {
  const value = parseManagedIamInput(fixture());
  const error = managedIamFailure(
    new AggregateError(
      [
        new Error(`login DUMMY_LOGIN ${value.databaseUrl} DUMMY_REDIS`),
        new Error("navigation http://example.invalid/sso/callback?code=DUMMY_CODE&state=public"),
        new Error("Authorization: Bearer DUMMY_AUTH\nCookie: sid=DUMMY_COOKIE\nSet-Cookie: sid=DUMMY_SET_COOKIE"),
      ],
      "managed failure",
    ),
    value,
  );
  expect(error.message).toContain("managed failure");
  expect(error.message).toContain("state=[REDACTED]");
  expect(error.message).not.toMatch(/DUMMY_|postgresql:\/\//);
});

test("managed CLI starts the managed Playwright config through node on PATH", async () => {
  await withOwnedTemporaryDirectory({
    prefix: "iam-e2e-managed-cli-",
    async run(directory) {
      const inputFile = join(directory, "input.json");
      const outputRecord = join(directory, "playwright-output");
      const workspace = fileURLToPath(new URL("../../", import.meta.url));
      await writeFile(inputFile, JSON.stringify(fixture()), { mode: 0o600 });
      await writeFile(
        join(directory, "node"),
        `#!/bin/sh
printf '%s' "$IAM_E2E_PLAYWRIGHT_OUTPUT_DIR" > "\${0%/*}/playwright-output"
printf 'node received: %s\n' "$@"
`,
        { mode: 0o700 },
      );

      try {
        const result = await runOwnedCommand({
          executable: process.execPath,
          args: ["--no-env-file", join(workspace, "src/runtime/cli.ts"), "managed"],
          cwd: directory,
          env: {
            PATH: directory,
            IAM_MANAGED_ACCEPTANCE_INPUT_FILE: inputFile,
            PLAYWRIGHT_BROWSERS_PATH: join(directory, "no-installed-browsers"),
          },
          timeoutMs: 10_000,
        });
        expect(result.output).toContain(
          [
            `node received: ${join(workspace, "node_modules/@playwright/test/cli.js")}`,
            "node received: test",
            "node received: --config",
            `node received: ${join(workspace, "playwright.managed.config.ts")}`,
          ].join("\n"),
        );
        expect(result.exitCode).toBe(0);
      } finally {
        if (await Bun.file(outputRecord).exists()) {
          const output = dirname(await readFile(outputRecord, "utf8"));
          if (dirname(output) === join(workspace, "test-results")) {
            await rm(output, { recursive: true, force: true });
          }
        }
      }
    },
  });
}, 15_000);
