import { resolveConfig } from "vite";
import { afterEach, expect, test, vi } from "vitest";

const configFile = `${import.meta.dirname}/../../vite.config.ts`;

afterEach(() => vi.unstubAllEnvs());

test("routes development requests to the first matching proxy and preserves callback URLs", async () => {
  vi.stubEnv("IAM_SSO_WEB_API_PREFIX", "/api/iam");
  const { server } = await resolveConfig({ configFile }, "serve");
  const routes = Object.entries(server.proxy ?? {});

  for (const [url, port, forwarded] of [
    ["/sso/thirdparty/oa?state=fixture", 30000],
    ["/sso/third-party/wx?state=fixture", 30000],
    ["/sso/third-party/wx/extra", 30002],
    ["/sso/wechat-qr/mobile/callback?state=fixture", 30000],
    ["/sso/wechat-qr/mobile/confirm/fixture", 30000],
    ["/sso/authorize?client=fixture", 30002],
    ["/oidc/authorize?client=fixture", 30002],
    ["/.well-known/oauth-authorization-server/oidc", 30002],
    ["/api/iam/auth/capabilities", 30000, "/auth/capabilities"],
    ["/api/iam/sso/user-info", 30002, "/sso/user-info"],
    ["/api/iam/delegations/search", 30005, "/delegations/search"],
  ] as const) {
    const match = routes.find(([context]) =>
      context.startsWith("^") ? new RegExp(context).test(url) : url.startsWith(context),
    );
    const proxy = match?.[1];
    expect(proxy, url).toMatchObject({ target: `http://localhost:${port}`, changeOrigin: true });
    if (typeof proxy !== "object") throw new Error(`Missing proxy options for ${url}`);
    expect(proxy.rewrite?.(url) ?? url).toBe(forwarded ?? url);
  }
});

test("strips the configured API prefix before forwarding requests", async () => {
  vi.stubEnv("IAM_SSO_WEB_API_PREFIX", " /custom/api/ ");
  const { server } = await resolveConfig({ configFile }, "serve");

  expect(server.proxy?.["/api/iam/auth"]).toBeUndefined();
  for (const [path, port] of [
    ["/auth", 30000],
    ["/sso", 30002],
    ["/delegations", 30005],
  ] as const) {
    const proxy = server.proxy?.[`/custom/api${path}`];
    expect(proxy).toMatchObject({ target: `http://localhost:${port}` });
    if (typeof proxy !== "object") throw new Error(`Missing proxy options for ${path}`);
    expect(proxy.rewrite?.(`/custom/api${path}/example?name=fixture`)).toBe(`${path}/example?name=fixture`);
  }
});

test.each(["", "/"])("uses direct routes for the root API prefix %j", async (prefix) => {
  vi.stubEnv("IAM_SSO_WEB_API_PREFIX", prefix);
  const { server } = await resolveConfig({ configFile }, "serve");

  expect(server.proxy?.["/api/iam/auth"]).toBeUndefined();
  expect(server.proxy?.["//auth"]).toBeUndefined();
  expect(server.proxy?.["/auth"]).toEqual({ target: "http://localhost:30000", changeOrigin: true });
});
