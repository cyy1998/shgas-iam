import { resolveConfig } from "vite";
import { expect, test } from "vitest";

test("routes development requests to the first matching proxy and preserves callback URLs", async () => {
  const { server } = await resolveConfig({ configFile: `${import.meta.dirname}/../../vite.config.ts` }, "serve");
  const routes = Object.entries(server.proxy ?? {});

  for (const [url, port, forwarded] of [
    ["/sso/thirdparty/oa?state=fixture", 30000],
    ["/sso/third-party/wx?state=fixture", 30000],
    ["/sso/third-party/wx/extra", 30002],
    ["/sso/wechat-qr/mobile/callback?state=fixture", 30000],
    ["/sso/wechat-qr/mobile/confirm/fixture", 30000],
    ["/sso/authorize?client=fixture", 30002],
    ["/oidc/authorize?client=fixture", 30002],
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
