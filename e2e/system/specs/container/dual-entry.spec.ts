import { Buffer } from "node:buffer";
import type { APIRequestContext, Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { createPkceS256Pair, receiveOidcAuthorizationCallback } from "../../src/journeys/oidc-rp.ts";
import type { E2ERunContext } from "../../src/runtime/e2e-context.ts";
import { test } from "../../src/runtime/e2e-test.ts";
import { smsBindingUsername } from "../../src/stubs/sms-provider.ts";

test.beforeEach(({ runtime }) => {
  expect(new URL(runtime.internalOrigin).hostname).not.toBe(new URL(runtime.origin).hostname);
});

// The worker maps only test-owned DNS names. Canonical URLs retain native Cookie/Host semantics.
function gatewayRequest(
  request: APIRequestContext,
  origin: string,
  path: string,
  options: Parameters<APIRequestContext["fetch"]>[1] = {},
) {
  const target = new URL(path, origin);
  return request.fetch(target.href, { ...options, maxRedirects: 0 });
}

async function login(page: Page, origin: string, runtime: E2ERunContext) {
  await expect(page).toHaveURL((url) => url.origin === origin && url.pathname === "/portal/login");
  await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
  await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.getByRole("button", { name: "跳过", exact: true }).click();
}

async function openLogin(
  protocol: "oidc" | "sso",
  tab: Page,
  runtime: E2ERunContext,
  state: string,
  extra: Record<string, string>,
) {
  const oidc = protocol === "oidc";
  const pkce = createPkceS256Pair();
  const client = oidc
    ? `${runtime.references.oidcClientCode}-dual`
    : `${runtime.references.customSsoClientCode}-business`;
  const redirectUri = oidc ? runtime.references.oidcRedirectUri : `${runtime.origin}/e2e/business/landing?view=orders`;
  const params = new URLSearchParams({
    ...(oidc
      ? { client_id: client, redirect_uri: redirectUri, response_type: "code", scope: "openid", nonce: state }
      : { client, redirectUrl: redirectUri }),
    state,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
    ...extra,
  });
  await tab.goto(`${runtime.origin}/${oidc ? "oidc/auth" : "sso/authorize"}?${params}`);
  await expect(tab.getByLabel("工号 / 账号")).toBeVisible();
  const handle = new URL(tab.url()).searchParams.get(`${protocol}Return`);
  expect(handle).toMatch(/^[\w-]{43}$/u);
  return { client, redirectUri, state, pkce, resume: `/${protocol}/resume?${protocol}Return=${handle}` };
}

for (const protocol of ["oidc", "sso"] as const) {
  const oidc = protocol === "oidc";
  type Pending = Awaited<ReturnType<typeof openLogin>>;
  async function checkCallback(tab: Page, runtime: E2ERunContext, pending: Pending) {
    const { state, pkce, client, redirectUri, resume } = pending;
    await expect(tab).toHaveURL((url) => url.searchParams.has("code"));
    const callback = new URL(tab.url());
    const request = tab.context().request;
    if (oidc) {
      const { code } = receiveOidcAuthorizationCallback(tab.url(), { redirectUri, state });
      expect(callback.searchParams.get("iss")).toBe(`${runtime.origin}/oidc`);
      const token = await gatewayRequest(request, runtime.origin, "/oidc/token", {
        method: "POST",
        form: {
          client_id: client,
          grant_type: "authorization_code",
          code,
          redirect_uri: redirectUri,
          code_verifier: pkce.verifier,
        },
      });
      expect(token.status()).toBe(200);
      const { id_token } = await token.json();
      expect(JSON.parse(Buffer.from(id_token.split(".")[1], "base64url").toString("utf8")).nonce).toBe(state);
    } else {
      expect(callback.origin + callback.pathname).toBe(`${runtime.origin}/e2e/business/callback`);
      expect(Object.fromEntries(callback.searchParams)).toMatchObject({
        client,
        redirectUrl: redirectUri,
        state,
        registered: "1",
      });
      const token = await gatewayRequest(request, runtime.origin, "/sso/token", {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${client}:e2e-business-secret-local-only`).toString("base64")}`,
        },
        form: {
          code: callback.searchParams.get("code") ?? "",
          redirect_uri: redirectUri,
          code_verifier: pkce.verifier,
        },
      });
      expect(token.status()).toBe(200);
      expect(await token.json()).toMatchObject({ data: { sid: expect.any(String), state } });
    }
    expect((await gatewayRequest(request, runtime.origin, resume)).status()).toBe(400);
  }

  for (const hasSession of [false, true]) {
    test(`two forced ${oidc ? "OIDC" : "Custom SSO"} logins only resume their own authentication (${hasSession ? "existing root" : "first login"})`, async ({
      page,
      runtime,
    }) => {
      const context = page.context();
      if (hasSession) {
        const initial = await openLogin(protocol, page, runtime, "initial", {});
        await login(page, runtime.origin, runtime);
        await checkCallback(page, runtime, initial);
      }
      const second = await context.newPage();
      const firstLogin = await openLogin(protocol, page, runtime, "first", { prompt: "login" });
      const secondLogin = await openLogin(protocol, second, runtime, "second", { max_age: "0" });
      const ordinary = hasSession ? undefined : await context.newPage();
      const reusable = ordinary && (await openLogin(protocol, ordinary, runtime, "reusable", {}));
      expect((await context.cookies()).some((cookie) => cookie.name === "oidc_login_completion")).toBe(false);
      await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
      await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
      await page.getByRole("button", { name: "安全登录" }).click();
      await expect(page.getByRole("button", { name: "跳过", exact: true })).toBeVisible();
      await second.reload();
      await expect(second.getByText(/要求重新验证身份/)).toBeVisible();
      const denied = await gatewayRequest(context.request, runtime.origin, secondLogin.resume);
      if (oidc) {
        const location = denied.headers().location;
        if (!location) throw new Error("Expected the second request to redirect to the RP");
        const failure = new URL(location);
        expect(failure.searchParams.get("error")).toBe("login_required");
        expect(failure.searchParams.get("state")).toBe(secondLogin.state);
        expect(failure.searchParams.has("code")).toBe(false);
      } else {
        expect(denied.status()).toBe(400);
        expect(denied.headers().location).toBeUndefined();
      }
      await page.reload({ waitUntil: "commit" });
      await checkCallback(page, runtime, firstLogin);
      if (ordinary && reusable) {
        await ordinary.reload({ waitUntil: "commit" });
        await checkCallback(ordinary, runtime, reusable);
      }
      await login(second, runtime.origin, runtime);
      await checkCallback(second, runtime, secondLogin);
    });
  }

  test(`${protocol} rejects a pending phone prompt after another tab switches accounts`, async ({ page, runtime }) => {
    const first = await openLogin(protocol, page, runtime, "pending-phone", { prompt: "login" });
    const loginUrl = page.url();
    await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
    await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
    await page.getByRole("button", { name: "安全登录" }).click();
    const skip = page.getByRole("button", { name: "跳过", exact: true });
    await expect(skip).toBeVisible();
    const second = await page.context().newPage();
    const switched = await openLogin(protocol, second, runtime, "switch", { prompt: "login" });
    await second.getByLabel("工号 / 账号").fill(smsBindingUsername);
    await second.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
    await second.getByRole("button", { name: "安全登录" }).click();
    await checkCallback(second, runtime, switched);
    const pendingResponse = page.waitForResponse((response) => response.url() === runtime.origin + first.resume);
    await skip.click();
    const response = await pendingResponse;
    if (oidc) {
      expect(response.status()).toBe(303);
      await expect(page).toHaveURL((url) => url.searchParams.get("error") === "login_required");
      const callback = new URL(page.url());
      expect(callback.searchParams.get("state")).toBe(first.state);
      expect(callback.searchParams.has("code")).toBe(false);
    } else {
      expect(response.status()).toBe(400);
      expect(response.headers().location).toBeUndefined();
    }
    await page.goto(loginUrl);
    await expect(page.getByText("登录请求已失效，请返回应用重新发起登录")).toBeVisible();
  });
}

test("OIDC and Custom SSO cannot satisfy each other's forced login by refreshing the same root", async ({
  page,
  runtime,
}) => {
  const { origin, references } = runtime;
  const context = page.context();
  const custom = await context.newPage();
  const destination = `${origin}/e2e/custom-sso/callback`;
  const root = async () => (await context.cookies(origin)).find(({ name }) => name === "global_session")?.value;

  await openLogin("oidc", page, runtime, "initial", {});
  await login(page, origin, runtime);
  await expect(page).toHaveURL((url) => url.searchParams.has("code"));
  const original = await root();
  expect(original).toBeTruthy();

  const oidc = await openLogin("oidc", page, runtime, "forced-oidc", { prompt: "login" });
  const query = new URLSearchParams({
    client: `${references.customSsoClientCode}-dual`,
    redirectUrl: destination,
    state: "forced-custom",
    max_age: "0",
  });
  await custom.goto(`${origin}/sso/authorize?${query}`);
  await expect(custom.getByText(/要求重新验证身份/)).toBeVisible();
  const customResume = `/sso/resume${new URL(custom.url()).search}`;

  await login(page, origin, runtime);
  await expect(page).toHaveURL((url) => url.searchParams.has("code"));
  receiveOidcAuthorizationCallback(page.url(), { redirectUri: references.oidcRedirectUri, state: oidc.state });
  expect((await root()) === original).toBe(true);
  await custom.reload();
  await expect(custom.getByText(/要求重新验证身份/)).toBeVisible();
  const pending = await gatewayRequest(context.request, origin, customResume);
  expect(pending.status()).toBe(400);
  expect(pending.headers().location).toBeUndefined();

  await openLogin("oidc", page, runtime, "still-pending", { max_age: "0" });
  await login(custom, origin, runtime);
  await expect(custom).toHaveURL(`${destination}?state=forced-custom`);
  expect((await root()) === original).toBe(true);
  expect((await gatewayRequest(context.request, origin, customResume)).status()).toBe(400);
  await page.reload();
  await expect(page.getByText(/要求重新验证身份/)).toBeVisible();
});

for (const entry of ["internal", "external"] as const) {
  test(`${entry} Discovery preserves configured identity with forged entry headers`, async ({ request, runtime }) => {
    const entryOrigin = entry === "internal" ? runtime.internalOrigin : runtime.origin;
    const response = await gatewayRequest(
      request,
      entryOrigin,
      "/oidc/.well-known/openid-configuration?issuer=https://attacker.example",
      {
        headers: {
          "X-IAM-Entry-Network": entry === "internal" ? "external" : "internal",
          "X-Forwarded-Host": "attacker.example",
          Forwarded: "host=attacker.example;proto=https",
        },
      },
    );
    expect(response.status()).toBe(200);
    const metadata = await response.json();
    expect(metadata).toMatchObject({
      issuer: `${entryOrigin}/oidc`,
      authorization_endpoint: `${entryOrigin}/oidc/auth`,
      token_endpoint: `${entryOrigin}/oidc/token`,
      revocation_endpoint: `${entryOrigin}/oidc/revoke`,
      introspection_endpoint: `${entryOrigin}/oidc/introspect`,
      claims_supported: expect.arrayContaining(["sid"]),
      userinfo_endpoint: `${entryOrigin}/oidc/me`,
      jwks_uri: `${entryOrigin}/oidc/jwks`,
      end_session_endpoint: `${entryOrigin}/oidc/session/end`,
      authorization_response_iss_parameter_supported: true,
    });
    expect(response.headers()["cache-control"]).toBe("public, max-age=300");
    expect(response.headers().pragma).toBeUndefined();
  });

  for (const logoutMode of ["cancel", "confirm"] as const) {
    test(`${entry} OIDC browser keeps entry and issuer through ${logoutMode} logout`, async ({
      page,
      request,
      runtime,
    }) => {
      const entryOrigin = entry === "internal" ? runtime.internalOrigin : runtime.origin;
      const clientId = `${runtime.references.oidcClientCode}-dual`;
      const redirectUri = runtime.references.oidcRedirectUri;
      const pkce = createPkceS256Pair();
      const state = `dual-entry-${entry}`;
      const authorization = new URL("/oidc/auth", entryOrigin);
      authorization.search = new URLSearchParams({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: "code",
        scope: "openid profile",
        state,
        nonce: state,
        code_challenge: pkce.challenge,
        code_challenge_method: "S256",
      }).toString();
      const navigation = page.waitForResponse((response) => new URL(response.url()).pathname === "/oidc/auth");
      await page.goto(authorization.href);
      const first = await navigation;
      expect(first.headers().location).toMatch(/^\/portal\/login\?oidcReturn=[\w-]{43}$/u);
      await expect(page.locator(".client-badge")).toHaveText(`E2E Dual Entry RP ${runtime.references.runId}`);
      const interaction = (await page.context().cookies(entryOrigin)).find(
        (cookie) => cookie.name === "oidc_interaction_binding",
      );
      expect(interaction).toMatchObject({
        domain: new URL(entryOrigin).hostname,
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      });
      const completion = page.waitForResponse((response) => new URL(response.url()).pathname === "/oidc/resume");
      await login(page, entryOrigin, runtime);
      expect(await (await completion).headerValues("set-cookie")).toEqual([]);
      await expect(page).toHaveURL(
        (url) => url.origin === runtime.origin && url.pathname === "/e2e/oidc/callback" && url.searchParams.has("code"),
      );
      const callback = new URL(page.url());
      expect(callback.searchParams.get("iss")).toBe(`${entryOrigin}/oidc`);
      expect(callback.searchParams.get("state")).toBe(state);
      const root = (await page.context().cookies(entryOrigin)).find((cookie) => cookie.name === "global_session");
      expect(root).toMatchObject({
        domain: new URL(entryOrigin).hostname,
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      });
      const other = entry === "internal" ? runtime.origin : runtime.internalOrigin;
      if (other !== entryOrigin)
        expect(
          (await page.context().cookies(other)).find((cookie) => cookie.name === "global_session"),
        ).toBeUndefined();
      const tokenResponse = await gatewayRequest(request, entryOrigin, "/oidc/token", {
        method: "POST",
        form: {
          client_id: clientId,
          grant_type: "authorization_code",
          code: callback.searchParams.get("code")!,
          redirect_uri: redirectUri,
          code_verifier: pkce.verifier,
        },
      });
      expect(tokenResponse.status()).toBe(200);
      const tokens = await tokenResponse.json();
      const claims = JSON.parse(Buffer.from(tokens.id_token.split(".")[1], "base64url").toString("utf8"));
      expect(claims).toMatchObject({ iss: `${entryOrigin}/oidc`, aud: clientId, nonce: state });
      const userInfo = () =>
        gatewayRequest(request, entryOrigin, "/oidc/me", {
          headers: { Authorization: `Bearer ${tokens.access_token}` },
        });
      const beforeLogout = await userInfo();
      expect(beforeLogout.status()).toBe(200);
      expect(await beforeLogout.json()).toMatchObject({
        sub: claims.sub,
        preferred_username: runtime.references.adminUsername,
      });
      const logoutPage = await page.goto(`${entryOrigin}/oidc/session/end`);
      const logoutCookies = await logoutPage?.headerValues("set-cookie");
      for (const name of ["oidc_logout_binding", "oidc_logout_request"]) {
        expect(logoutCookies?.find((cookie) => cookie.startsWith(`${name}=`))).toContain("Path=/oidc/session/end;");
      }
      const confirmation = page.waitForResponse((response) => {
        const target = new URL(response.url());
        return (
          response.request().method() === "POST" &&
          target.origin === entryOrigin &&
          target.pathname === "/oidc/session/end/confirm"
        );
      });
      const form = page.locator('form[id="op.logoutForm"]');
      const action =
        logoutMode === "cancel" ? 'button[type="submit"]:not([name])' : 'button[name="logout"][value="yes"]';
      await form.locator(action).click();
      expect([302, 303]).toContain((await confirmation).status());
      await expect(page).toHaveURL(
        `${entryOrigin}/oidc/session/end/${logoutMode === "cancel" ? "cancelled" : "success"}`,
      );
      const after = await userInfo();
      expect(after.status()).toBe(logoutMode === "cancel" ? 200 : 401);
      const retainedRoot = (await page.context().cookies(entryOrigin)).find(
        (cookie) => cookie.name === "global_session",
      );
      if (logoutMode === "cancel") expect(retainedRoot?.value).toBe(root?.value);
      else expect(retainedRoot).toBeUndefined();
    });
  }
  test(`${entry} Custom browser completes gateway callback via iam-sso-callback plugin`, async ({
    page,
    request,
    runtime,
  }) => {
    const entryOrigin = entry === "internal" ? runtime.internalOrigin : runtime.origin;
    const customClient = `${runtime.references.customSsoClientCode}-dual`;
    const destination = `${entryOrigin}/e2e/custom-sso/callback?view=orders&filter=a%2Bb`;
    const state = `dual-entry-${entry}`;
    const authorization = new URL("/sso/authorize", entryOrigin);
    authorization.search = new URLSearchParams({ client: customClient, redirectUrl: destination, state }).toString();
    const firstResponse = page.waitForResponse((response) => new URL(response.url()).pathname === "/sso/authorize");
    await page.goto(authorization.href);
    const loginLocation = (await firstResponse).headers().location;
    if (!loginLocation) throw new Error("Custom SSO authorization did not redirect to login");
    expect(loginLocation).toMatch(/^\/portal\/login\?ssoReturn=[\w-]{43}$/u);
    await expect(page.locator(".client-badge")).toHaveText(`E2E Dual Entry Custom SSO ${runtime.references.runId}`);
    const resumed = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === entryOrigin && url.pathname === "/sso/resume";
    });
    const gatewayCallback = page.waitForResponse(
      (response) =>
        response.request().isNavigationRequest() && new URL(response.url()).pathname === "/e2e/dual/sso/callback",
    );
    const landingResponse = page.waitForResponse(
      (response) =>
        response.request().isNavigationRequest() &&
        new URL(response.url()).origin === entryOrigin &&
        new URL(response.url()).pathname === "/e2e/custom-sso/callback",
    );
    await login(page, entryOrigin, runtime);
    const resumeResponse = await resumed;
    expect(resumeResponse.request().method()).toBe("GET");
    expect(new URL(resumeResponse.url()).search).toBe(new URL(loginLocation, entryOrigin).search);
    expect(resumeResponse.status()).toBe(302);
    const callbackResponse = await gatewayCallback;
    const actualCallback = new URL(callbackResponse.url());
    expect(actualCallback.origin).toBe(entryOrigin);
    expect(actualCallback.searchParams.get("client")).toBe(customClient);
    expect(actualCallback.searchParams.get("code")).toBeTruthy();
    expect(actualCallback.searchParams.get("redirectUrl")).toBe(destination);
    expect(actualCallback.searchParams.get("state")).toBe(state);
    const landingUrl = `${destination}&state=${encodeURIComponent(state)}`;
    expect(callbackResponse.status()).toBe(302);
    expect(callbackResponse.headers().location).toBe(landingUrl);
    await expect(page).toHaveURL(landingUrl);
    expect((await landingResponse).status()).toBe(200);
    const roots = (await page.context().cookies()).filter((cookie) => cookie.name === "global_session");
    expect(roots).toHaveLength(1);
    expect(roots[0]).toMatchObject({
      domain: new URL(entryOrigin).hostname,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    });
    const other = entry === "internal" ? runtime.origin : runtime.internalOrigin;
    const otherCookies = await page.context().cookies(other);
    expect(otherCookies.find((cookie) => cookie.name === "global_session")).toBeUndefined();
    const localCookieName = `local_${customClient}_session`;
    const localCookie = (await page.context().cookies(entryOrigin)).find((cookie) => cookie.name === localCookieName);
    if (!localCookie?.value) throw new Error("Gateway callback did not set the application session Cookie");
    expect(localCookie).toMatchObject({
      domain: new URL(entryOrigin).hostname,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    });
    expect(otherCookies.find((cookie) => cookie.name === localCookieName)).toBeUndefined();
    const cookieUserInfo = await gatewayRequest(page.request, entryOrigin, "/api/iam/sso/user-info", {
      headers: { Client: customClient },
    });
    expect(cookieUserInfo.status()).toBe(200);
    const expectedUserInfo = { data: { profile: { username: runtime.references.adminUsername } } };
    expect(await cookieUserInfo.json()).toMatchObject(expectedUserInfo);
    const userInfo = () =>
      gatewayRequest(request, entryOrigin, "/api/iam/sso/user-info", {
        headers: { Authorization: localCookie.value, Client: customClient },
      });
    const before = await userInfo();
    expect(before.status()).toBe(200);
    expect(await before.json()).toMatchObject(expectedUserInfo);
    await page.goto(`${entryOrigin}/sso/logout?${new URLSearchParams({ redirectUrl: `${entryOrigin}/portal/login` })}`);
    await expect(page).toHaveURL(`${entryOrigin}/portal/login`);
    const after = await userInfo();
    expect(after.status()).toBe(401);
    expect(
      (await page.context().cookies(entryOrigin)).find((cookie) => cookie.name === "global_session"),
    ).toBeUndefined();
    const removedCallback = await gatewayRequest(request, entryOrigin, "/sso/callback");
    expect(removedCallback.status()).toBe(404);
  });

  test(`${entry} business callback stays registered and exchanges its Code through APISIX`, async ({
    page,
    request,
    runtime,
  }) => {
    const entryOrigin = entry === "internal" ? runtime.internalOrigin : runtime.origin;
    const businessClient = `${runtime.references.customSsoClientCode}-business`;
    const destination = `${entryOrigin}/e2e/business/landing?view=orders`;
    const state = `business-${entry}`;
    await page.goto(
      `${entryOrigin}/sso/authorize?${new URLSearchParams({ client: businessClient, redirectUrl: destination, state })}`,
    );
    const callbackResponse = page.waitForResponse(
      (response) =>
        response.request().isNavigationRequest() &&
        new URL(response.url()).origin === runtime.origin &&
        new URL(response.url()).pathname === "/e2e/business/callback",
    );
    await login(page, entryOrigin, runtime);
    await expect(page).toHaveURL(
      (url) =>
        url.origin === runtime.origin && url.pathname === "/e2e/business/callback" && url.searchParams.has("code"),
    );
    expect((await callbackResponse).status()).toBe(200);
    const callback = new URL(page.url());
    expect(callback.searchParams.get("registered")).toBe("1");
    expect(callback.searchParams.get("redirectUrl")).toBe(destination);
    expect(callback.searchParams.get("client")).toBe(businessClient);
    expect(callback.searchParams.get("state")).toBe(state);
    expect(callback.searchParams.has("token")).toBe(false);
    const exchanged = await gatewayRequest(request, entryOrigin, "/sso/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`${businessClient}:e2e-business-secret-local-only`).toString("base64")}`,
      },
      form: { code: callback.searchParams.get("code")!, redirect_uri: destination },
    });
    expect(exchanged.status()).toBe(200);
    const result = await exchanged.json();
    expect(result.data.sid).toBeTruthy();
    expect(result.data.ttl).toBeGreaterThan(0);
    const userInfo = await gatewayRequest(request, entryOrigin, "/api/iam/sso/user-info", {
      headers: { Authorization: result.data.sid, Client: businessClient },
    });
    expect(userInfo.status()).toBe(200);
    expect(await userInfo.json()).toMatchObject({
      data: { profile: { username: runtime.references.adminUsername } },
    });
    const landingResponse = await page.goto(destination);
    expect(landingResponse?.status()).toBe(200);
    await expect(page).toHaveURL(destination);
  });
}

for (const path of ["/oidc/.well-known/openid-configuration", "/sso/.well-known/authentication-configuration"]) {
  test(`unknown authority cannot select an issuer at ${path}`, async ({ request, runtime }) => {
    const unknown = new URL(runtime.origin);
    unknown.hostname = "unknown.iam.localhost";
    const response = await gatewayRequest(request, unknown.origin, path, {
      headers: { "X-IAM-Entry-Network": "internal" },
    });
    expect(response.status()).toBe(404);
    expect(response.headers()["set-cookie"]).toBeUndefined();
  });
}

test("configured entry metadata uses shared JWKS without merging distinct issuer identities", async ({
  request,
  runtime,
}) => {
  const internal = await gatewayRequest(request, runtime.internalOrigin, "/oidc/jwks");
  const external = await gatewayRequest(request, runtime.origin, "/oidc/jwks");
  expect(internal.status()).toBe(200);
  expect(external.status()).toBe(200);
  const internalKeys = await internal.json();
  expect(internalKeys.keys.length).toBeGreaterThan(0);
  expect(internalKeys).toEqual(await external.json());
});

test("APISIX preserves M2M authentication on the canonical path and compatibility alias", async ({
  request,
  runtime,
}) => {
  for (const origin of [runtime.internalOrigin, runtime.origin]) {
    for (const [apikey, status] of [
      [runtime.internalApiKey, 200],
      ["invalid", 401],
    ] as const) {
      const headers = { apikey };
      const canonical = await gatewayRequest(request, origin, "/api/iam/internal/authz", { headers });
      expect(canonical.status()).toBe(status);
      const body = await canonical.json();
      for (const path of ["/api/iam/auth/internal-authz", "/api/iam/auth/internal-authz/"]) {
        const legacy = await gatewayRequest(request, origin, path, { headers });
        expect(legacy.status()).toBe(status);
        expect(await legacy.json()).toEqual(body);
      }
    }
  }
});

test("APISIX routes the fixed OA and WeCom callbacks on both entry hosts", async ({ request, runtime }) => {
  for (const origin of [runtime.internalOrigin, runtime.origin]) {
    for (const path of ["/sso/thirdparty/oa", "/sso/third-party/wx", "/sso/third-party/wx/"]) {
      const callback = await gatewayRequest(request, origin, path);
      expect(callback.status()).toBe(422);
      expect((await callback.json()).code).toBe("COMMON.VALIDATION_FAILED");
    }
  }
});

test("both entries offer desktop WeCom QR and the internal entry denies mobile QR", async ({ request, runtime }) => {
  for (const [origin, forgedEntry] of [
    [runtime.internalOrigin, "external"],
    [runtime.origin, "internal"],
  ] as const) {
    const headers = { "X-IAM-Entry-Network": forgedEntry };
    const capabilities = await gatewayRequest(request, origin, "/api/iam/auth/capabilities", { headers });
    expect(capabilities.status()).toBe(200);
    expect(await capabilities.json()).toMatchObject({ data: { wechatQrEnabled: true } });

    const creation = await gatewayRequest(request, origin, "/api/iam/auth/wechat-qr", { method: "POST", headers });
    expect(creation.status()).toBe(400);
    expect(await creation.json()).toMatchObject({ code: "COMMON.BAD_REQUEST" });
  }

  const internalMobile = await gatewayRequest(request, runtime.internalOrigin, "/sso/wechat-qr/mobile/test");
  expect(internalMobile.status()).toBe(404);
});

test("APISIX separates SSO protocol URLs from the subject delivery prefix", async ({ request, runtime }) => {
  for (const path of ["/api/iam/sso/.well-known/authentication-configuration", "/sso/user-info", "/sso/authz"]) {
    const response = await gatewayRequest(request, runtime.origin, path);
    expect(response.status()).toBe(404);
  }
});
