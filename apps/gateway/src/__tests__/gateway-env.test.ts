import { expect, test } from "bun:test";
import { parseGatewayEnv } from "../env";

const source = {
  IAM_GATEWAY_DATABASE_URL: "postgresql://test:test@127.0.0.1:5432/test",
  IAM_GATEWAY_APISIX_ADMIN_URL: "http://127.0.0.1:9180/apisix/admin",
  IAM_GATEWAY_APISIX_ADMIN_KEY: "test-admin-key",
};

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
