import { expect, test } from "bun:test";
import { parseManifestScope } from "../domain/manifest";
import { parseGatewayEnv } from "../platform/env";

const source = {
  IAM_GATEWAY_ENV: "test",
  IAM_GATEWAY_DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test",
  IAM_GATEWAY_APISIX_ADMIN_URL: "http://127.0.0.1:9180/apisix/admin",
  IAM_GATEWAY_APISIX_ADMIN_KEY: "test-admin-key",
};

test.each(["test", "  staging-2 ", "0", "qa-"])("startup accepts scope environment %j", (env) => {
  const parsed = parseGatewayEnv({ ...source, IAM_GATEWAY_ENV: env });
  expect(parsed.env).toBe(env.trim());
  expect(parseManifestScope(`${parsed.env}:app`).env).toBe(parsed.env);
});

test.each([undefined, "", "  ", "DEV", "-test", "pre_prod", "dev:app", "pre.prod"])(
  "startup rejects environment %j",
  (env) => {
    expect(() => parseGatewayEnv({ ...source, IAM_GATEWAY_ENV: env })).toThrow("IAM_GATEWAY_ENV");
    if (env !== undefined) expect(() => parseManifestScope(`${env.trim()}:app`)).toThrow();
  },
);

test("startup defaults to a database pool of four connections", () => {
  expect(parseGatewayEnv(source).dbPoolMax).toBe(4);
});

test.each([
  ["1", 1],
  [" 12 ", 12],
  ["100", 100],
])("startup accepts a database pool size of %j", (value, expected) => {
  expect(parseGatewayEnv({ ...source, IAM_GATEWAY_DB_POOL_MAX: value }).dbPoolMax).toBe(expected);
});

test.each(["", "  "])("startup uses the default database pool size for a blank value %j", (value) => {
  expect(parseGatewayEnv({ ...source, IAM_GATEWAY_DB_POOL_MAX: value }).dbPoolMax).toBe(4);
});

test.each(["0", "101", "1.5"])("startup rejects an invalid database pool size of %j", (value) => {
  expect(() => parseGatewayEnv({ ...source, IAM_GATEWAY_DB_POOL_MAX: value })).toThrow("IAM_GATEWAY_DB_POOL_MAX");
});

test("startup uses info logging by default", () => {
  expect(parseGatewayEnv(source).logLevel).toBe("info");
});

test.each(["fatal", "error", "warn", "info", "debug", "trace", "silent"])(
  "startup accepts the log level %s",
  (level) => {
    expect(parseGatewayEnv({ ...source, IAM_GATEWAY_LOG_LEVEL: level }).logLevel).toBe(level);
  },
);

test.each(["", "  "])("startup uses info logging for a blank log level %j", (level) => {
  expect(parseGatewayEnv({ ...source, IAM_GATEWAY_LOG_LEVEL: level }).logLevel).toBe("info");
});

test("startup rejects an unsupported log level", () => {
  expect(() => parseGatewayEnv({ ...source, IAM_GATEWAY_LOG_LEVEL: "verbose" })).toThrow(
    "IAM_GATEWAY_LOG_LEVEL must be an allowed value",
  );
});

test("startup uses the default listener and request budgets", () => {
  expect(parseGatewayEnv(source)).toMatchObject({
    port: 30004,
    hostname: "0.0.0.0",
    maxRequestBytes: 1048576,
    operationTimeoutMs: 60000,
    apisixRequestTimeoutMs: 10000,
    shutdownTimeoutMs: 70000,
  });
});

test("blank numeric settings use the default listener port and request budgets", () => {
  expect(
    parseGatewayEnv({
      ...source,
      IAM_GATEWAY_PORT: "",
      IAM_GATEWAY_MAX_REQUEST_BYTES: "",
      IAM_GATEWAY_OPERATION_TIMEOUT_MS: "",
      IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS: "",
      IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: "",
    }),
  ).toMatchObject({
    port: 30004,
    maxRequestBytes: 1_048_576,
    operationTimeoutMs: 60_000,
    apisixRequestTimeoutMs: 10_000,
    shutdownTimeoutMs: 70_000,
  });
});

test.each([
  ["IAM_GATEWAY_PORT", "3e4"],
  ["IAM_GATEWAY_PORT", "65536"],
  ["IAM_GATEWAY_MAX_REQUEST_BYTES", "4096.0"],
  ["IAM_GATEWAY_MAX_REQUEST_BYTES", "16777217"],
  ["IAM_GATEWAY_OPERATION_TIMEOUT_MS", "500ms"],
  ["IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS", "0x10"],
  ["IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS", "240001"],
  ["IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS", "7e4"],
  ["IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS", "300001"],
])("startup rejects invalid numeric setting %s=%s", (key, value) => {
  expect(() => parseGatewayEnv({ ...source, [key]: value })).toThrow(key);
});

test("the operation budget cannot exceed 240 seconds with an otherwise valid shutdown budget", () => {
  const budgets = { ...source, IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: "240002" };
  expect(parseGatewayEnv({ ...budgets, IAM_GATEWAY_OPERATION_TIMEOUT_MS: "240000" }).operationTimeoutMs).toBe(240_000);
  expect(() => parseGatewayEnv({ ...budgets, IAM_GATEWAY_OPERATION_TIMEOUT_MS: "240001" })).toThrow(
    /^Invalid Gateway startup configuration: IAM_GATEWAY_OPERATION_TIMEOUT_MS /u,
  );
});

test("the APISIX request budget can equal the operation budget, and shutdown requires more time", () => {
  const budgets = {
    ...source,
    IAM_GATEWAY_OPERATION_TIMEOUT_MS: "10000",
    IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS: "10000",
    IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: "10001",
  };
  expect(parseGatewayEnv(budgets)).toMatchObject({
    operationTimeoutMs: 10_000,
    apisixRequestTimeoutMs: 10_000,
    shutdownTimeoutMs: 10_001,
  });
  expect(() => parseGatewayEnv({ ...budgets, IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS: "10001" })).toThrow(
    "IAM_GATEWAY_APISIX_REQUEST_TIMEOUT_MS must not exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS",
  );
  expect(() => parseGatewayEnv({ ...budgets, IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS: "10000" })).toThrow(
    "IAM_GATEWAY_SHUTDOWN_TIMEOUT_MS must exceed IAM_GATEWAY_OPERATION_TIMEOUT_MS",
  );
});

test.each([
  "http://127.0.0.1:9180/apisix/admin",
  "http://[::1]:9180/apisix/admin",
  "http://localhost:9180/apisix/admin",
  "http://apisix:9180/apisix/admin",
])("accepts and trims a local APISIX Admin URL %s", (url) => {
  expect(
    parseGatewayEnv({
      ...source,
      IAM_GATEWAY_APISIX_ADMIN_URL: `  ${url}  `,
      IAM_GATEWAY_APISIX_ADMIN_KEY: "  test-admin-key  ",
      IAM_GATEWAY_HOSTNAME: "  ",
    }),
  ).toMatchObject({ apisixAdminUrl: url, apisixAdminKey: "test-admin-key", hostname: "0.0.0.0" });
});

test.each([
  "http:///private-path",
  "http://private-user:private-password@apisix:9180/apisix/admin",
  "http://@apisix:9180/apisix/admin",
  "http://apisix:9180/apisix/admin?key=private-query",
  "http://apisix:9180/apisix/admin#private-fragment",
  "http://apisix:9180/apisix/admin?",
  "http://apisix:9180/apisix/admin#",
])("rejects malformed or restricted APISIX Admin URL %s without disclosing it", (url) => {
  let failure: unknown;
  try {
    parseGatewayEnv({ ...source, IAM_GATEWAY_APISIX_ADMIN_URL: url });
  } catch (error) {
    failure = error;
  }
  expect(failure).toBeInstanceOf(Error);
  expect(String(failure)).toContain("IAM_GATEWAY_APISIX_ADMIN_URL");
  expect(String(failure)).not.toContain(url);
  expect(String(failure)).not.toContain("private-");
});

test("startup reports an invalid PostgreSQL URL and blank Admin Key by field name", () => {
  expect(() =>
    parseGatewayEnv({
      ...source,
      IAM_GATEWAY_DATABASE_URL: "mysql://gateway:private-gateway-password@postgres/iam",
      IAM_GATEWAY_APISIX_ADMIN_KEY: "  ",
    }),
  ).toThrow(
    /^Invalid Gateway startup configuration: IAM_GATEWAY_DATABASE_URL must be a PostgreSQL URL, IAM_GATEWAY_APISIX_ADMIN_KEY must not be blank$/u,
  );
});
