import { describe, expect, spyOn, test } from "bun:test";
import { createUserDocumentCommandComposition } from "@backend/documents/jobs/documents/command";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { parseUserDocumentCommandEnv } from "@backend/surfaces/ops/env";
import Redis from "ioredis";
import { parseUserDocumentRepairArgs } from "../user-document-repair";

describe("user-document commands", () => {
  test.each(
    [
      ["--retry-user-id", "1"],
      ["--retry-version", "1"],
      ["--retry-user-id", "0", "--retry-version", "1"],
      ["--retry-user-id", "1", "--retry-version", "01"],
      ["--retry-user-id", "1", "--retry-version", "1", "--subject-access-only"],
      ["--force", "--subject-access-only"],
      ["--force", "--retry-user-id", "1", "--retry-version", "1"],
    ].map((argv) => ({ argv })),
  )("explicit retry rejects invalid argv %j before creating resources", ({ argv }) => {
    expect(() => parseUserDocumentRepairArgs(argv)).toThrow(RangeError);
  });

  test("explicit retry argv preserves a bigint version without rounding", () => {
    expect(parseUserDocumentRepairArgs(["--retry-user-id", "7", "--retry-version", "9007199254740993"])).toMatchObject({
      retryPostPublication: { userId: 7, version: "9007199254740993" },
    });
  });

  test("force argv selects bounded bulk repair", () => {
    expect(parseUserDocumentRepairArgs(["--force", "--limit", "20"])).toMatchObject({ force: true, limit: 20 });
  });

  test("aborting User Document repair disconnects its offline Redis client", async () => {
    const controller = new AbortController();
    const composition = createUserDocumentCommandComposition({
      env: parseUserDocumentCommandEnv({
        NODE_ENV: "test",
        IAM_OPS_DATABASE_URL: "postgres://unused:unused@localhost/unused",
        IAM_OPS_REDIS_URL: "redis://localhost:6379/0",
      }),
      logger: createLogger({ nodeEnv: "test", sourceApp: LoggerSourceApp.Ops, logLevel: "silent" }),
      deadlineMs: 1_000,
      limit: 1,
      subjectAccessOnly: { shutdownMessage: "Ops Subject Access repair shutting down" },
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
