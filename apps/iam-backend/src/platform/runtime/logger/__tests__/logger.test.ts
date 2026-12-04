import { describe, expect, test } from "bun:test";
import { buildLoggerOptions, createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import pino from "pino";

describe("shared logger policy", () => {
  test("buildLoggerOptions provides baseline redaction and accepts additional paths", () => {
    const options = buildLoggerOptions({
      nodeEnv: "test",
      extraRedactPaths: ["*.accessToken", "custom.pin", "custom.pin"],
    });
    const records: unknown[] = [];
    const logger = pino(options, {
      write(message) {
        records.push(JSON.parse(message));
      },
    });

    logger.info({ req: { headers: { authorization: "private" } }, custom: { pin: "1234", operation: "login" } });

    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      req: { headers: { authorization: "[REDACTED]" } },
      custom: { pin: "[REDACTED]", operation: "login" },
    });
  });

  test("creates independent logger instances with separate bindings and levels", () => {
    const apiLogger = createLogger({
      nodeEnv: "test",
      logLevel: "debug",
      logFormat: "json",
      sourceApp: LoggerSourceApp.Api,
      extraRedactPaths: ["api.secret"],
    });
    const ssoLogger = createLogger({
      nodeEnv: "test",
      logLevel: "error",
      logFormat: "json",
      sourceApp: LoggerSourceApp.SsoApi,
      extraRedactPaths: ["sso.secret"],
    });

    expect(apiLogger.bindings().sourceApp).toBe(LoggerSourceApp.Api);
    expect(ssoLogger.bindings().sourceApp).toBe(LoggerSourceApp.SsoApi);
    expect(apiLogger.level).toBe("debug");
    expect(ssoLogger.level).toBe("error");
    expect(apiLogger).not.toBe(ssoLogger);
  });
});
