import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { clients } from "@iam/backend/platform/db/schema/public";
import { ClientSsoProtocol, OidcClientType, OidcScope, OidcTokenEndpointAuthMethod } from "@iam/contracts-core";
import { expect } from "@playwright/test";
import type { UserManager, UserManagerSettings } from "oidc-client-ts";
import { createE2eDatabase } from "../../src/runtime/database.ts";
import { test } from "../../src/runtime/e2e-test.ts";

declare global {
  interface Window {
    manager: UserManager;
  }
}

test.use({ locale: "zh-CN", trace: "off" });

async function startRp(authority: string, clientId: string) {
  const bundle = await readFile(
    new URL("./dist/browser/oidc-client-ts.js", import.meta.resolve("oidc-client-ts/package.json")),
  );
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", origin).pathname;
    if (path === "/oidc-client-ts.js") {
      response.writeHead(200, { "Content-Type": "text/javascript" }).end(bundle);
      return;
    }
    if (!["/", "/callback", "/silent-callback", "/post-logout"].includes(path)) {
      response.writeHead(404).end();
      return;
    }
    const settings: UserManagerSettings = {
      authority,
      client_id: clientId,
      response_type: "code",
      scope: "openid profile",
      redirect_uri: `${origin}/callback`,
      silent_redirect_uri: `${origin}/silent-callback`,
      post_logout_redirect_uri: `${origin}/post-logout`,
      loadUserInfo: true,
      automaticSilentRenew: false,
    };
    response
      .writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" })
      .end(`<!doctype html>
      <title>OIDC browser RP</title>
      <script src="/oidc-client-ts.js"></script>
      <script>
        window.manager = new oidc.UserManager({
          ...${JSON.stringify(settings)},
          userStore: new oidc.WebStorageStateStore({store: sessionStorage})
        });
      </script>
      <button onclick="manager.signinRedirect()">Sign in</button>
      <button onclick="manager.signoutRedirect({state:'logout'})">Sign out</button>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected an RP loopback port");
  const origin = `http://127.0.0.1:${address.port}`;
  return { origin, close: () => server[Symbol.asyncDispose]() };
}

test("oidc-client-ts uses cross-origin PKCE, rotates and revokes tokens and completes both logout paths", async ({
  page,
  runtime,
}) => {
  const issuer = `${runtime.origin}/oidc`;
  const clientId = `sdk-${randomUUID()}`;
  const { origin, close } = await startRp(issuer, clientId);
  try {
    const database = createE2eDatabase(runtime.databaseUrl);
    try {
      await database.db.insert(clients).values({
        clientCode: clientId,
        clientName: "Browser SDK",
        clientSecret: randomUUID(),
        extAttributes: {},
        ssoEnabled: true,
        ssoConfig: {
          protocol: ClientSsoProtocol.Oidc,
          clientType: OidcClientType.Public,
          pkceRequired: true,
          tokenEndpointAuthMethods: [OidcTokenEndpointAuthMethod.None],
          allowedScopes: [OidcScope.OpenId, OidcScope.Profile],
          redirectUris: [`${origin}/callback`, `${origin}/silent-callback`],
          postLogoutRedirectUris: [`${origin}/post-logout`],
          refreshToken: { enabled: true },
        },
      });
    } finally {
      await database.close();
    }

    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    const preflights: number[] = [];
    cdp.on("Network.responseReceived", ({ type, response }) => {
      if (type === "Preflight" && response.url === `${issuer}/me`) preflights.push(response.status);
    });
    const revoked: { type: string | null; status: number }[] = [];
    page.on("response", (response) => {
      if (response.url() === `${issuer}/revoke` && response.request().method() === "POST") {
        revoked.push({
          type: new URLSearchParams(response.request().postData() ?? "").get("token_type_hint"),
          status: response.status(),
        });
      }
    });
    await page.goto(origin);
    expect(await page.evaluate(() => location.origin)).not.toBe(runtime.origin);
    const storageKey = `oidc.user:${issuer}:${clientId}`;
    async function signIn(interactive: boolean) {
      const authorization = page.waitForRequest((request) => request.url().startsWith(`${issuer}/auth?`));
      await page.getByRole("button", { name: "Sign in" }).click();
      const params = new URL((await authorization).url()).searchParams;
      expect(params.get("code_challenge_method")).toBe("S256");
      expect(params.get("code_challenge")).toMatch(/^[\w-]{43}$/u);
      if (interactive) {
        await expect(page).toHaveURL((url) => url.origin === runtime.origin && url.pathname === "/portal/login");
        await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
        await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
        await page.getByRole("button", { name: "安全登录" }).click();
        await page.getByRole("button", { name: "跳过", exact: true }).click();
      }
      await expect(page).toHaveURL((url) => url.origin === origin && url.pathname === "/callback");
      await page.waitForLoadState("domcontentloaded");
      const userInfo = page.waitForResponse(
        (response) => response.url() === `${issuer}/me` && response.request().method() === "GET",
      );
      const profile = await page.evaluate(async (key) => {
        const user = await window.manager.signinCallback();
        if (!user?.id_token || !user.refresh_token || !user.access_token) throw new Error("Incomplete token set");
        const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
        const payload = user.id_token.split(".")[1];
        if (!payload) throw new Error("Missing ID Token claims");
        const claims = JSON.parse(atob(payload.replaceAll("-", "+").replaceAll("_", "/")));
        return {
          sid: claims.sid,
          subjectMatches: claims.sub === user.profile.sub,
          username: user.profile.preferred_username,
          stored:
            stored?.access_token === user.access_token &&
            stored?.refresh_token === user.refresh_token &&
            stored?.id_token === user.id_token,
        };
      }, storageKey);
      const response = await userInfo;
      expect(response.status()).toBe(200);
      expect(await response.json()).toMatchObject({ preferred_username: runtime.references.adminUsername });
      expect(profile).toEqual({
        sid: expect.stringMatching(/^sid_[\w-]{43}$/u),
        username: runtime.references.adminUsername,
        subjectMatches: true,
        stored: true,
      });
    }

    const discovery = page.waitForResponse(`${issuer}/.well-known/openid-configuration`);
    await signIn(true);
    const metadata = await discovery;
    expect(metadata.status()).toBe(200);
    expect(await metadata.request().headerValue("origin")).toBe(origin);
    expect(metadata.headers()["access-control-allow-origin"]).toBe("*");
    expect(preflights).toContain(204);
    const refresh = page.waitForResponse(
      (response) => response.url() === `${issuer}/token` && response.request().method() === "POST",
    );
    const rotated = await page.evaluate(async (key) => {
      const previous = await window.manager.getUser();
      const next = await window.manager.signinSilent();
      if (!previous || !next?.refresh_token || !next.access_token) return false;
      const stored = JSON.parse(sessionStorage.getItem(key) ?? "null");
      return (
        previous.refresh_token !== next.refresh_token &&
        previous.access_token !== next.access_token &&
        stored?.refresh_token === next.refresh_token &&
        stored.access_token === next.access_token
      );
    }, storageKey);
    expect(rotated).toBe(true);
    const tokenResponse = await refresh;
    expect(tokenResponse.status()).toBe(200);
    expect(new URLSearchParams(tokenResponse.request().postData() ?? "").get("grant_type")).toBe("refresh_token");

    await page.evaluate(() => window.manager.revokeTokens());
    expect(revoked).toEqual([
      { type: "access_token", status: 200 },
      { type: "refresh_token", status: 200 },
    ]);
    await signIn(false);
    async function signOut(withHint: boolean) {
      if (!withHint) await page.evaluate(() => window.manager.removeUser());
      const logout = page.waitForResponse((response) => response.url().startsWith(`${issuer}/session/end?`));
      await page.getByRole("button", { name: "Sign out" }).click();
      const response = await logout;
      const params = new URL(response.url()).searchParams;
      expect(params.has("id_token_hint")).toBe(withHint);
      if (withHint) {
        expect(response.status()).toBe(303);
        expect(response.headers().location).toBe(`${origin}/post-logout?state=${params.get("state")}`);
      } else {
        expect(params.get("client_id")).toBe(clientId);
        expect(response.status()).toBe(200);
        await expect(page.getByText("IAM 统一身份认证", { exact: true })).toBeVisible();
        await expect(page.getByRole("heading", { name: "退出登录" })).toBeVisible();
        await page.getByRole("button", { name: "确认退出" }).click();
      }
      await expect(page).toHaveURL((url) => url.origin === origin && url.pathname === "/post-logout");
      await page.waitForLoadState("domcontentloaded");
      expect(await page.evaluate(async () => (await window.manager.signoutCallback())?.userState)).toBe("logout");
      expect((await page.context().cookies(runtime.origin)).some((cookie) => cookie.name === "global_session")).toBe(
        false,
      );
    }
    await signOut(true);
    await signIn(true);
    await signOut(false);
  } finally {
    await close();
  }
});
