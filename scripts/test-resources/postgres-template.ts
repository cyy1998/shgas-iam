import { join } from "node:path";
import process from "node:process";
import { TEST_POSTGRES_URL_ENV } from "@iam/test-support/dedicated-postgres-test-url";
import { runOwnedCommand } from "@iam/test-support/owned-command";

type PostgresTemplateOptions = {
  databaseUrl: string;
  root: string;
  logFile?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  templateName?: string;
};

export async function preparePostgresTemplate({
  databaseUrl,
  root,
  logFile,
  env = process.env,
  signal,
  templateName = "iam_test_template",
}: PostgresTemplateOptions): Promise<string> {
  const result = await runOwnedCommand({
    executable: "bun",
    args: ["--no-env-file", "test-integration/db/support/prepare-postgres-template.ts", templateName],
    cwd: join(root, "apps/iam-backend"),
    env: { ...env, [TEST_POSTGRES_URL_ENV]: databaseUrl },
    signal,
    logFile,
  });
  if (result.exitCode !== 0) throw new Error(`PostgreSQL test template migration failed:\n${result.output}`);
  return templateName;
}
