import { describe, expect, spyOn, test } from "bun:test";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createUserDocumentReadinessCommandComposition } from "@backend/surfaces/ops/composition/user-document-readiness-command";
import Redis from "ioredis";

describe("User Document readiness command", () => {
  test("aborting User Document readiness disconnects its offline Redis client", async () => {
    const controller = new AbortController();
    const composition = createUserDocumentReadinessCommandComposition({
      databaseUrl: "postgres://unused:unused@localhost/unused",
      buildBatchSize: 1,
      logger: createLogger({ nodeEnv: "test", sourceApp: LoggerSourceApp.Ops, logLevel: "silent" }),
      deadlineMs: 1_000,
      redis: { host: "localhost", port: 6379, db: 0 },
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
});
