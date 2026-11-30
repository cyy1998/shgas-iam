import { expect, test } from "bun:test";

test.each([
  ["development", "auto", "pretty"],
  ["test", "auto", "json"],
  ["production", "auto", "json"],
  ["development", "json", "json"],
  ["production", "pretty", "pretty"],
])("createLogger uses %s/%s to write %s logs to stdout", async (nodeEnv, logFormat, expectedFormat) => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `
        import { createLogger, LoggerSourceApp } from "@iam/runtime/logger";
        const logger = createLogger({
          nodeEnv: ${JSON.stringify(nodeEnv)},
          logFormat: ${JSON.stringify(logFormat)},
          logLevel: "debug",
          sourceApp: LoggerSourceApp.AuthApi,
        });
        logger.debug({ event: "test.event", requestId: "req-1", traceId: "trace-1" }, "logger smoke");
        await new Promise((resolve, reject) => logger.flush((error) => error ? reject(error) : resolve()));
      `,
    ],
    {
      env: { ...process.env, FORCE_COLOR: "0" },
      stdout: "pipe",
      stderr: "inherit",
      signal: AbortSignal.timeout(5_000),
    },
  );
  const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  expect(code).toBe(0);

  if (expectedFormat === "pretty") {
    expect(stdout).toMatch(/DEBUG .*logger smoke/);
  } else {
    expect(JSON.parse(stdout)).toMatchObject({
      level: 20,
      msg: "logger smoke",
      sourceApp: "auth-api",
      event: "test.event",
      requestId: "req-1",
      traceId: "trace-1",
    });
  }
});
