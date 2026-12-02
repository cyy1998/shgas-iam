import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { SMS_CODE_REGEX } from "@iam/contracts";
import { withOwnedTemporaryDirectory } from "@iam/test-support/process-smoke-harness";
import Redis from "ioredis";
import type { E2EScenarioReferences } from "../seed/seed.ts";
import type { SmsDeliveryTarget } from "../stubs/sms-provider.ts";
import { type E2EComposeRun, readE2EComposeRun, runComposeCommand } from "./compose-runtime.ts";
import { restorePostgresSnapshot } from "./postgres-snapshot.ts";

export interface E2ERunContext {
  version: 4;
  runId: string;
  project: string;
  projectDirectory: string;
  artifactDirectory: string;
  resourceRecordPath: string;
  origin: string;
  internalOrigin: string;
  wecomMobileOrigin: string;
  stubsOrigin: string;
  stubsToken: string;
  databaseUrl: string;
  redisUrl: string;
  redisSnapshotPath: string;
  adminPassword: string;
  internalApiKey: string;
  references: E2EScenarioReferences;
}

export type E2ERedisSnapshotEntry = { key: string; ttlMs: number; valueBase64: string };

export async function readE2ERunContext(path = process.env.IAM_E2E_CONTEXT_PATH): Promise<E2ERunContext> {
  if (!path) throw new Error("IAM_E2E_CONTEXT_PATH is required for Container E2E");
  const context: E2ERunContext = JSON.parse(await readFile(path, "utf8"));
  if (context?.version !== 4) throw new Error("Unsupported E2E runtime context");
  return context;
}

export async function resetE2EState(context: E2ERunContext) {
  const run = await readE2EResourceRun(context);
  const entries: E2ERedisSnapshotEntry[] = JSON.parse(await readFile(context.redisSnapshotPath, "utf8"));
  const running = await runComposeCommand(run, ["ps", "--status", "running", "-q", "worker"], { timeoutMs: 10_000 });
  if (running.exitCode !== 0) throw new Error(`E2E could not check Worker status:\n${running.output}`);
  // The managed runner also captures Compose warnings from stderr.
  if (!/^[a-f0-9]{12}(?:[a-f0-9]{52})?$/mu.test(running.output)) await startWorker(run);
  await restorePostgresSnapshot(run);

  const redis = new Redis(context.redisUrl, {
    lazyConnect: true,
    connectTimeout: 5_000,
    commandTimeout: 10_000,
    retryStrategy: () => null,
  });
  try {
    await redis.connect();
    // Keep the seeded Redis state visible as a unit to services that remain live.
    const restore = redis.multi().flushdb();
    for (const { key, ttlMs, valueBase64 } of entries) {
      restore.restore(key, ttlMs, Buffer.from(valueBase64, "base64"), "REPLACE");
    }
    const results = await restore.exec();
    if (!results) throw new Error("E2E Redis snapshot transaction did not execute");
    for (const [error] of results) {
      if (error) throw new Error("E2E Redis snapshot restore failed", { cause: error });
    }
  } finally {
    redis.disconnect();
  }

  await resetE2EStubs(context.stubsOrigin, context.stubsToken, context.references.runId);
}

export async function stopE2EWorker(context: E2ERunContext) {
  const result = await runComposeCommand(await readE2EResourceRun(context), ["stop", "worker"], { timeoutMs: 30_000 });
  if (result.exitCode !== 0) throw new Error(`E2E could not stop Worker:\n${result.output}`);
}

export async function startE2EWorker(context: E2ERunContext) {
  await startWorker(await readE2EResourceRun(context));
}

async function startWorker(run: E2EComposeRun) {
  const result = await runComposeCommand(
    run,
    ["up", "--detach", "--no-build", "--no-deps", "--no-recreate", "--wait", "--wait-timeout", "40", "worker"],
    { timeoutMs: 45_000 },
  );
  if (result.exitCode !== 0) throw new Error(`E2E could not start Worker:\n${result.output}`);
}

async function readE2EResourceRun(context: E2ERunContext) {
  const run = await readE2EComposeRun(context.projectDirectory, context.resourceRecordPath);
  if (run.record.project !== context.project) throw new Error("E2E resource record does not match the runtime context");
  return run;
}

async function resetE2EStubs(stubsOrigin: string, stubsToken: string, runId: string) {
  const response = await fetch(new URL("/_stubs/reset", stubsOrigin), {
    method: "POST",
    headers: { authorization: `Bearer ${stubsToken}`, "content-type": "application/json" },
    body: JSON.stringify({ runId }),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  await response.body?.cancel();
  if (response.status !== 204) {
    throw new Error(`E2E stubs reset failed (HTTP ${response.status})`);
  }
}

export async function readDeliveredSmsCode(
  context: Pick<E2ERunContext, "stubsOrigin" | "stubsToken">,
  { phoneNumber, purpose }: SmsDeliveryTarget,
  options: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal } = {},
) {
  const url = new URL("/_stubs/sms", context.stubsOrigin);
  url.search = new URLSearchParams({ phoneNumber, purpose }).toString();
  const timeoutMs = options.timeoutMs ?? 5_000;
  const intervalMs = options.intervalMs ?? 100;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    options.signal?.throwIfAborted();
    const requestTimeout = AbortSignal.timeout(3_000);
    const response = await fetch(url, {
      headers: { authorization: `Bearer ${context.stubsToken}` },
      redirect: "error",
      signal: options.signal ? AbortSignal.any([options.signal, requestTimeout]) : requestTimeout,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`E2E stubs SMS readback failed (HTTP ${response.status})`);
    }
    const payload: unknown = await response.json();
    const code =
      typeof payload === "object" && payload !== null && "code" in payload && typeof payload.code === "string"
        ? payload.code
        : "";
    if (SMS_CODE_REGEX.test(code)) return code;
    if (Date.now() + intervalMs > deadline) break;
    await delay(intervalMs, undefined, { signal: options.signal });
  }
  throw new Error("The SMS provider did not deliver a verification code");
}

export async function readE2EServiceLogs(
  context: E2ERunContext,
  service: string,
  options: { since?: Date; tail?: number } = {},
) {
  const args = ["logs", "--no-color", "--no-log-prefix"];
  if (options.since !== undefined) args.push("--since", options.since.toISOString());
  if (options.tail !== undefined) args.push("--tail", String(options.tail));
  const run = await readE2EResourceRun(context);
  return await withOwnedTemporaryDirectory({
    prefix: "iam-e2e-service-logs-",
    async run(directory) {
      // Redaction assertions need the full requested log range, and the file is removed before returning.
      const logFile = join(directory, "service.log");
      const result = await runComposeCommand(run, [...args, service], { timeoutMs: 10_000, logFile });
      if (result.exitCode !== 0) throw new Error(`E2E could not read ${service} logs (exit ${result.exitCode})`);
      return await readFile(logFile, "utf8");
    },
  });
}
