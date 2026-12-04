import { expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createUserDocumentCommandComposition } from "@backend/documents/jobs/documents/command";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { parseWorkerEnv } from "@backend/surfaces/worker/env";
import Redis from "ioredis";

test("aborting the User Document repair child disconnects its offline Redis client", async () => {
  const controller = new AbortController();
  const composition = createUserDocumentCommandComposition({
    env: parseWorkerEnv({
      NODE_ENV: "test",
      IAM_WORKER_DATABASE_URL: "postgres://unused:unused@localhost/unused",
      IAM_WORKER_REDIS_URL: "redis://localhost:6379/0",
    }),
    logger: createLogger({ nodeEnv: "test", sourceApp: LoggerSourceApp.Worker, logLevel: "silent" }),
    deadlineMs: 1_000,
    limit: 1,
    postgresInvocationId: randomUUID(),
    subjectAccessOnly: { shutdownMessage: "worker Subject Access repair shutting down" },
    signal: controller.signal,
  });
  const disconnect = spyOn(Redis.prototype, "disconnect");
  try {
    controller.abort();
    expect(disconnect).toHaveBeenCalledTimes(1);
  } finally {
    disconnect.mockRestore();
    await composition.shutdown("command-completed");
  }
});
