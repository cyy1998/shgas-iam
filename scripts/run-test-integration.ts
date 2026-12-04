#!/usr/bin/env bun
import "./require-linux.ts";
import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";
import {
  type ApisixAdminEndpoint,
  parseApisixAdminConfig,
  testApisixAdminKeyEnv,
  testApisixAdminUrlEnv,
  verifyApisixAdminBaseline,
} from "@iam/test-support/apisix-admin";
import { formatResourceFailure, runOwnedCommand } from "@iam/test-support/owned-command";
import {
  type IntegrationTask,
  parseIntegrationArguments,
  parsePositiveInt,
  selectIntegrationTasks,
  testPostgresUrlEnv,
  testRedisUrlEnv,
} from "./test-resources/integration-selection.ts";
import { preparePostgresTemplate } from "./test-resources/postgres-template.ts";
import {
  formatRedisSlotUrl,
  integrationRedisSlotLimit,
  verifyRedisDatabaseSlotSupport,
} from "./test-resources/redis-preflight.ts";

const localEndpoints = {
  [testPostgresUrlEnv]: "postgresql://iam_test:iam_test@127.0.0.1:55432/iam_test",
  [testRedisUrlEnv]: "redis://127.0.0.1:56379/0",
  [testApisixAdminUrlEnv]: "http://127.0.0.1:59180/apisix/admin",
  [testApisixAdminKeyEnv]: "iam-gateway-integration-admin-key",
};

const defaultTestTimeoutMs = process.env.CI ? 15_000 : 10_000;

const taskPriority = [
  "@iam/ops",
  "@iam/admin-api",
  "@iam/integration-api",
  "@iam/auth-api",
  "@iam/documents",
  "@iam/sso-api",
  "@iam/worker",
  "@iam/gateway-apisix",
  "@iam/db",
];
const priority = (task: IntegrationTask) => {
  const rank = taskPriority.indexOf(task.name);
  return rank === -1 ? taskPriority.length : rank;
};
const taskLabel = ({ name, shard }: IntegrationTask) => (shard === undefined ? name : `${name}-shard-${shard}`);

async function preflight<T>(service: string, variables: string, check: () => Promise<T>): Promise<T> {
  try {
    return await check();
  } catch (error) {
    throw new Error(
      `${service} test infrastructure is unavailable or invalid. Run pnpm test:infra:up locally or check ${variables}.`,
      { cause: error },
    );
  }
}

async function prepareTaskEnvironments(
  root: string,
  logDirectory: string,
  tasks: IntegrationTask[],
  signal: AbortSignal,
): Promise<Map<IntegrationTask, NodeJS.ProcessEnv>> {
  const endpoints = { ...localEndpoints };
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    delete process.env[name];
    delete process.env[name.toLowerCase()];
  }
  const environment = { ...process.env };
  for (const name of Object.keys(localEndpoints) as (keyof typeof localEndpoints)[]) {
    endpoints[name] = environment[name]?.trim() ?? localEndpoints[name];
    delete environment[name];
  }
  delete environment.IAM_TEST_POSTGRES_TEMPLATE;

  const postgresUrl = endpoints[testPostgresUrlEnv];
  const redisUrl = endpoints[testRedisUrlEnv];
  let templateName: string | undefined;
  let apisix: ApisixAdminEndpoint | undefined;
  if (tasks.some(({ resources }) => resources.postgres)) {
    templateName = await preflight("PostgreSQL", testPostgresUrlEnv, () =>
      preparePostgresTemplate({
        databaseUrl: postgresUrl,
        root,
        signal,
        logFile: join(logDirectory, "template-migration.log"),
      }),
    );
  }
  if (tasks.some(({ resources }) => resources.redis)) {
    await preflight("Redis", testRedisUrlEnv, () => verifyRedisDatabaseSlotSupport(redisUrl));
  }
  if (tasks.some(({ resources }) => resources.apisix)) {
    apisix = await preflight("APISIX", `${testApisixAdminUrlEnv} and ${testApisixAdminKeyEnv}`, async () => {
      const external =
        process.env[testApisixAdminUrlEnv] !== undefined || process.env[testApisixAdminKeyEnv] !== undefined;
      const config = parseApisixAdminConfig(external ? process.env : localEndpoints);
      await verifyApisixAdminBaseline(config, { signal, timeoutMs: 2000, requestTimeoutMs: 1000 });
      return config;
    });
  }

  let redisSlot = 0;
  return new Map(
    tasks.map((task) => [
      task,
      {
        ...environment,
        ...(task.resources.postgres && {
          [testPostgresUrlEnv]: postgresUrl,
          IAM_TEST_POSTGRES_TEMPLATE: templateName,
        }),
        ...(task.resources.redis && { [testRedisUrlEnv]: formatRedisSlotUrl(redisUrl, ++redisSlot) }),
        ...(task.resources.apisix &&
          apisix && {
            [testApisixAdminUrlEnv]: apisix.adminUrl,
            [testApisixAdminKeyEnv]: apisix.adminKey,
          }),
      },
    ]),
  );
}

type TaskExecution = {
  root: string;
  logDirectory: string;
  tasks: IntegrationTask[];
  taskEnvironments: Map<IntegrationTask, NodeJS.ProcessEnv>;
  options: { concurrency: number; timeoutMs: number; cleanupTimeoutMs: number };
  controller: AbortController;
};

type TaskOutcome = {
  status: "passed" | "failed" | "canceled";
  durationMs: number;
  logPath: string;
  exitCode?: number;
  failure?: unknown;
};

async function executeTasks({ root, logDirectory, tasks, taskEnvironments, options, controller }: TaskExecution) {
  const outcomes = new Map<IntegrationTask, TaskOutcome>();
  const canceledAfterFailure = new Error("Integration canceled after a task failed");
  const cancelRemaining = () => controller.abort(canceledAfterFailure);
  let next = 0;

  async function work() {
    while (!controller.signal.aborted) {
      const task = tasks[next++];
      if (!task) return;
      const packageName = encodeURIComponent(taskLabel(task).replace(/^@iam\//u, ""));
      const logPath = join(logDirectory, `${packageName}.log`);
      const start = performance.now();
      let status: TaskOutcome["status"] = "passed";
      let exitCode: number | undefined;
      let failure: unknown;
      try {
        const cwd = join(root, task.directory);
        const result = await runOwnedCommand({
          cwd,
          env: taskEnvironments.get(task),
          signal: controller.signal,
          timeoutMs: options.timeoutMs,
          cleanupTimeoutMs: options.cleanupTimeoutMs,
          onExecutionFailure: cancelRemaining,
          executable: "bun",
          args: [
            "--no-env-file",
            "test",
            "--max-concurrency=1",
            `--timeout=${defaultTestTimeoutMs}`,
            "--bail",
            ...task.files.map((file) => `./${file}`),
          ],
          logFile: logPath,
        });
        if (result.exitCode !== 0) {
          exitCode = result.exitCode;
          throw new Error(`exited with code ${exitCode}`);
        }
      } catch (error) {
        if (error === controller.signal.reason) status = "canceled";
        else {
          status = "failed";
          failure = error;
        }
        cancelRemaining();
      }
      outcomes.set(task, { status, durationMs: Math.round(performance.now() - start), logPath, exitCode, failure });
    }
  }

  const concurrency = Math.min(tasks.length, options.concurrency);
  console.log(`[integration] Scheduling ${tasks.length} tasks with concurrency ${concurrency}`);
  await Promise.all(Array.from({ length: concurrency }, work));

  const failures: unknown[] = [];
  for (const task of tasks) {
    const outcome = outcomes.get(task);
    if (!outcome) continue;
    const { status, durationMs, logPath, exitCode, failure } = outcome;
    console.log(`[integration] ${taskLabel(task)} ${status} in ${durationMs} ms; log ${logPath}`);
    if (status === "failed") {
      failures.push(new Error(`${taskLabel(task)} failed; see ${logPath}`, { cause: failure }));
      if (exitCode) process.exitCode ||= exitCode;
    }
  }
  if (controller.signal.aborted && controller.signal.reason !== canceledAfterFailure) {
    failures.unshift(controller.signal.reason);
  }
  return failures;
}

const controller = new AbortController();
const onInterrupt = () => controller.abort(new Error("Integration interrupted by SIGINT"));
const onTerminate = () => controller.abort(new Error("Integration interrupted by SIGTERM"));
process.on("SIGINT", onInterrupt);
process.on("SIGTERM", onTerminate);
const started = performance.now();
let timer: NodeJS.Timeout | undefined;
const failures: unknown[] = [];
try {
  const parsed = parseIntegrationArguments(process.argv.slice(2));
  const options = {
    ...parsed,
    concurrency:
      parsed.concurrency ??
      parsePositiveInt(process.env.IAM_TEST_INTEGRATION_CONCURRENCY ?? "3", "IAM_TEST_INTEGRATION_CONCURRENCY"),
  };
  const root = process.cwd();
  const tasks = selectIntegrationTasks(root, options).sort((left, right) => priority(left) - priority(right));
  if (tasks.filter((task) => task.resources.redis).length > integrationRedisSlotLimit) {
    throw new Error(`Integration Redis supports at most ${integrationRedisSlotLimit} task slots`);
  }
  timer = setTimeout(
    () => controller.abort(new Error(`Integration deadline exceeded after ${options.timeoutMs}ms`)),
    options.timeoutMs,
  );
  const logDirectory = join("test-results", "integration", randomUUID(), "logs");
  await mkdir(logDirectory, { recursive: true });
  const taskEnvironments = await prepareTaskEnvironments(root, logDirectory, tasks, controller.signal);
  failures.push(...(await executeTasks({ root, logDirectory, tasks, taskEnvironments, options, controller })));
} catch (error) {
  failures.push(error);
} finally {
  clearTimeout(timer);
  console.log(`[integration] Total wall time ${Math.round(performance.now() - started)} ms`);
  process.off("SIGINT", onInterrupt);
  process.off("SIGTERM", onTerminate);
}
if (failures.length > 0) {
  for (const failure of failures) console.error(formatResourceFailure(failure));
  process.exitCode ||= 1;
} else if (controller.signal.aborted) {
  console.error(formatResourceFailure(controller.signal.reason));
  process.exitCode = 1;
}
