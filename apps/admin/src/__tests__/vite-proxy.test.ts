import { resolveConfig } from "vite";
import { afterEach, expect, test, vi } from "vitest";

const configFile = `${import.meta.dirname}/../../vite.config.ts`;

afterEach(() => vi.unstubAllEnvs());

test.each([
  { value: "/api/iam", prefix: "/api/iam" },
  { value: " /custom/api/ ", prefix: "/custom/api" },
])("routes Admin and SSO requests under $prefix", async ({ value, prefix }) => {
  vi.stubEnv("IAM_ADMIN_WEB_API_PREFIX", value);
  const { server } = await resolveConfig({ configFile }, "serve");

  for (const [path, port] of [
    ["/admin", 30001],
    ["/rpc", 30001],
    ["/sso", 30002],
  ] as const) {
    const proxy = server.proxy?.[`${prefix}${path}`];
    expect(proxy).toMatchObject({ target: `http://localhost:${port}` });
    if (typeof proxy !== "object") throw new Error(`Missing proxy options for ${path}`);
    expect(proxy.rewrite?.(`${prefix}${path}/example?name=fixture`)).toBe(`${path}/example?name=fixture`);
  }
});

test.each(["", "/"])("uses direct routes for the root API prefix %j", async (prefix) => {
  vi.stubEnv("IAM_ADMIN_WEB_API_PREFIX", prefix);
  const { server } = await resolveConfig({ configFile }, "serve");

  expect(server.proxy?.["/api/iam/rpc"]).toBeUndefined();
  expect(server.proxy?.["//rpc"]).toBeUndefined();
  expect(server.proxy?.["/rpc"]).toEqual({ target: "http://localhost:30001", changeOrigin: true });
});
