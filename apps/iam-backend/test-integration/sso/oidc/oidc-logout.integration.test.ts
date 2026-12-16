import { describe, expect, it } from "bun:test";
import { Buffer } from "node:buffer";
import { seedUser } from "@backend/platform/db/testing";
import { createOidcSigningKeys } from "@backend/protocols/oidc/sso";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { createTestUserSession, oidcFixture as fixture, ssoSigningKeyJson, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();
const postLogoutRedirectUri = "https://rp.example/logout?kept=yes";
const logoutState = 'state&<"=';

async function issueTokens(f: Awaited<ReturnType<typeof fixture>>) {
  const authorization = await f.authorize({ scope: "openid" });
  const code = new URL(authorization.headers.get("Location")!).searchParams.get("code")!;
  const tokenResponse = await f.request("/oidc/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: f.clientId,
      grant_type: "authorization_code",
      code,
      redirect_uri: "https://rp.example/callback",
      code_verifier: "v".repeat(43),
    }),
  });
  expect(tokenResponse.status).toBe(200);
  const tokens: { id_token: string; access_token: string } = await tokenResponse.json();
  return tokens;
}

async function setup(redirectUri = postLogoutRedirectUri) {
  const f = await fixture(redisHarness(), {
    withTokens: true,
    subjectFacts: {
      async read(subjectIdentifier) {
        return {
          subjectIdentifier,
          sourceVersion: "1",
          profile: { username: "test", name: "测试", phone: null },
          employments: [],
        };
      },
    },
  });
  await f.setClient((value) => ({
    ...value,
    ssoConfig:
      value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
        ? { ...value.ssoConfig, postLogoutRedirectUris: [redirectUri] }
        : value.ssoConfig,
  }));
  await f.login();
  const tokens = await issueTokens(f);
  const rootToken = f.cookies.get("global_session")!;
  const parameters = (extra: Record<string, string> = {}) =>
    new URLSearchParams({
      id_token_hint: tokens.id_token,
      client_id: f.clientId,
      post_logout_redirect_uri: redirectUri,
      state: logoutState,
      ...extra,
    });
  const confirmationParameters = parameters();
  confirmationParameters.delete("id_token_hint");
  return Object.assign(f, { tokens, rootToken, logoutParameters: parameters, confirmationParameters });
}
type Fixture = Awaited<ReturnType<typeof setup>>;
async function begin(f: Fixture, parameters = f.confirmationParameters, post = false) {
  const response = await f.request(
    post ? "/oidc/session/end" : `/oidc/session/end?${parameters}`,
    post ? { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: parameters } : {},
  );
  const html = await response.text();
  return { response, html, xsrf: /name="xsrf" value="([^"]+)"/u.exec(html)?.[1] ?? "" };
}
async function confirm(f: Fixture, xsrf: string, yes = true, extra: Record<string, string> = {}) {
  return await f.request("/oidc/session/end/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ xsrf, ...(yes ? { logout: "yes" } : {}), ...extra }),
  });
}
async function rootStatus(f: Fixture, token = f.rootToken) {
  return await f.operations.run(
    async (operation) => (await f.kernel.forOperation(operation).resolveUserSession(token)).status,
  );
}
async function use(f: Fixture, accessToken = f.tokens.access_token) {
  return await f.request("/oidc/me", { headers: { Authorization: `Bearer ${accessToken}` } });
}

async function legacyParameters(f: Fixture) {
  const hint = await f.signing.sign({ iss: f.issuer, aud: f.clientId, sub: f.subjectIdentifier, exp: 1, iat: 0 });
  return f.logoutParameters({ id_token_hint: hint });
}

describe("OIDC logout HTTP and PostgreSQL", () => {
  it.each(["legacy", "different root"])("requires confirmation for a %s hint with the same subject", async (kind) => {
    const f = await setup();
    const legacy = kind === "legacy";
    const current = legacy ? f.rootToken : await f.login();
    const parameters = legacy ? await legacyParameters(f) : f.logoutParameters();
    const response = await f.request("/oidc/session/end", {
      method: "POST",
      headers: { "Accept-Language": "en" },
      body: parameters,
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('<form id="op.logoutForm" method="post" action="/oidc/session/end/confirm">');
    expect(html).toContain("No, stay signed in");
    expect(html).not.toContain(parameters.get("id_token_hint") ?? "");
    expect(response.headers.get("Content-Security-Policy")).toMatch(
      /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; form-action 'self' https:\/\/rp\.example; base-uri 'none'; frame-ancestors 'none'$/u,
    );
    for (const cookie of ["oidc_logout_binding", "oidc_logout_request"]) {
      const header = response.headers.getSetCookie().find((value) => value.startsWith(`${cookie}=`));
      expect(header).toContain("HttpOnly");
      expect(header).toContain("SameSite=Lax");
      expect(header).toContain("Path=/oidc/session/end");
    }
    expect(await rootStatus(f, current)).toBe("resolved");
    expect((await use(f)).status).toBe(200);
    const xsrf = /name="xsrf" value="([^"]+)"/u.exec(html)?.[1];
    if (!xsrf) throw new Error("Expected a logout confirmation token");
    expect((await confirm(f, xsrf)).status).toBe(303);
    expect(await rootStatus(f, current)).toBe("terminated");
    expect((await use(f)).status).toBe(legacy ? 401 : 200);
  });

  it("preserves the cookie when immediate logout cannot confirm revocation", async () => {
    const f = await setup();
    f.scope.failNext("revoke");
    const { response } = await begin(f, f.logoutParameters());
    expect(response.status).toBe(503);
    expect(response.headers.get("Location")).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    expect(await rootStatus(f)).toBe("resolved");
    expect(f.reports).toContainEqual(
      expect.objectContaining({
        event: "oidc_logout_effect",
        revocation: expect.objectContaining({ status: "unknown" }),
      }),
    );
  });

  it("skips confirmation for a matching hint and a registered Public native URI", async () => {
    const redirectUri = "com.example.app:/signed-out";
    const f = await setup(redirectUri);
    const { response } = await begin(f, f.logoutParameters());
    expect(response.status).toBe(303);
    const target = new URL(redirectUri);
    target.searchParams.set("state", logoutState);
    expect(response.headers.get("Location")).toBe(target.href);
    expect((await use(f)).status).toBe(401);
  });

  it("allows the registered native scheme in the confirmation CSP without a hint", async () => {
    const f = await setup("com.example.app:/signed-out");
    const start = await begin(f);
    expect(start.response.status).toBe(200);
    expect(start.response.headers.get("Content-Security-Policy")).toContain("form-action 'self' com.example.app:;");
  });

  it.each(["127.0.0.1", "[::1]"])(
    "requires exact post_logout_redirect_uri matching for Public loopback %s",
    async (host) => {
      const registered = `http://${host}/signed-out?kept=yes`;
      const f = await setup(registered);
      const unregisteredPort = await begin(
        f,
        f.logoutParameters({ post_logout_redirect_uri: `http://${host}:49213/signed-out?kept=yes` }),
      );
      expect(unregisteredPort.response.status).toBe(400);
      expect(JSON.parse(unregisteredPort.html)).toMatchObject({ error: "invalid_request" });
      const { response } = await begin(f, f.logoutParameters({ post_logout_redirect_uri: registered }));
      expect(response.status).toBe(303);
      const target = new URL(registered);
      target.searchParams.set("state", logoutState);
      expect(response.headers.get("Location")).toBe(target.href);
    },
  );

  it("rejects an explicitly empty logout hint even when client_id matches", async () => {
    const f = await setup();
    const start = await begin(f, f.logoutParameters({ id_token_hint: "" }));
    expect(start.response.status).toBe(400);
    expect(JSON.parse(start.html)).toMatchObject({
      error: "invalid_request",
      error_description: "Invalid id_token_hint",
    });
    expect(await rootStatus(f)).toBe("resolved");
  });

  it.each([false, true])("keeps default logout navigation relative when confirmed=%s", async (yes) => {
    const f = await setup();
    const start = await begin(f, new URLSearchParams());
    expect(start.response.status).toBe(200);
    expect(start.html).toContain('<html lang="zh-CN">');
    expect(start.html).toContain("<p>确认要退出统一身份认证登录状态吗？</p>");
    expect(start.html).toContain("保持登录");
    expect(start.response.headers.get("Content-Security-Policy")).toMatch(
      /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; form-action 'self' https:\/\/iam\.example; base-uri 'none'; frame-ancestors 'none'$/u,
    );
    expect(start.html).toContain('<form id="op.logoutForm" method="post" action="/oidc/session/end/confirm">');
    const response = await confirm(f, start.xsrf, yes);
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(yes ? "/oidc/session/end/success" : "/oidc/session/end/cancelled");
    const status = await rootStatus(f);
    expect(status).toBe(yes ? "terminated" : "resolved");
    const landing = await f.request(response.headers.get("Location")!);
    expect(landing.status).toBe(200);
    expect(await landing.text()).toContain(yes ? "<h1>已退出登录</h1>" : "<h1>已取消退出</h1>");
    const en = await f.request(response.headers.get("Location")!, { headers: { "Accept-Language": "en-US" } });
    expect(await en.text()).toContain(yes ? "<h1>Signed out</h1>" : "<h1>Sign out cancelled</h1>");
    for (const page of [landing, en]) {
      expect(page.headers.get("Content-Security-Policy")).toMatch(
        /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; base-uri 'none'; frame-ancestors 'none'$/u,
      );
    }
  });
  it.each([null, logoutState])(
    "accepts client_id without a hint and returns state=%s on confirmation",
    async (state) => {
      const f = await setup();
      await f.setClient((value) => ({ ...value, clientName: `Reports <Q&A> "daily" 'draft'` }));
      const parameters = new URLSearchParams({
        client_id: f.clientId,
        ui_locales: "en",
        post_logout_redirect_uri: postLogoutRedirectUri,
      });
      if (state !== null) parameters.set("state", state);
      const start = await begin(f, parameters);
      expect(start.response.status).toBe(200);
      expect(start.html).toContain('<form id="op.logoutForm" method="post" action="/oidc/session/end/confirm">');
      expect(start.html).toContain(
        "<p>Reports &lt;Q&amp;A&gt; &quot;daily&quot; &#39;draft&#39; requested to sign you out of IAM. Do you want to sign out?</p>",
      );
      expect(start.response.headers.get("Content-Security-Policy")).toMatch(
        /^default-src 'none'; style-src 'sha256-[A-Za-z0-9+/]{43}='; form-action 'self' https:\/\/rp\.example; base-uri 'none'; frame-ancestors 'none'$/u,
      );

      const response = await confirm(f, start.xsrf);
      expect(response.status).toBe(303);
      const target = new URL(postLogoutRedirectUri);
      if (state !== null) target.searchParams.set("state", state);
      expect(response.headers.get("Location")).toBe(target.href);
      expect((await use(f)).status).toBe(401);
    },
  );
  it.each([false, true])(
    "matching hint via GET/form POST=%s immediately terminates only the request root during Maintenance",
    async (post) => {
      const f = await setup();
      const otherRoot = await f.login();
      const otherTokens = await issueTokens(f);
      f.cookies.set("global_session", f.rootToken);
      await f.setClient((value) => ({ ...value, status: ClientStatus.Maintenance }));
      const before = f.state.reads;
      const inventory = await f.oidcState.snapshot();
      const parameters = f.logoutParameters();
      parameters.delete("client_id");
      const { response, html } = await begin(f, parameters, post);
      expect(html).toBe("");
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.getSetCookie()).toEqual([expect.stringMatching(/^global_session=;.*Max-Age=0/iu)]);
      expect(await f.oidcState.snapshot()).toEqual(inventory);
      expect(response.status).toBe(303);
      const target = new URL(response.headers.get("Location")!);
      expect(target.origin).toBe("https://rp.example");
      expect(target.searchParams.get("kept")).toBe("yes");
      expect(target.searchParams.get("state")).toBe(logoutState);
      expect(f.state.reads).toBe(before);
      expect(f.cookies.get("global_session")).toBe("");
      expect(await rootStatus(f)).toBe("terminated");
      expect(await rootStatus(f, otherRoot)).toBe("resolved");
      await f.setClient((value) => ({ ...value, status: ClientStatus.Enable }));
      expect((await use(f, otherTokens.access_token)).status).toBe(200);
      expect((await use(f)).status).toBe(401);
      expect(f.reports).toContainEqual(
        expect.objectContaining({
          event: "oidc_logout_effect",
          revocation: expect.objectContaining({ status: "terminated" }),
        }),
      );
    },
  );
  it("keeps confirmation available when the user is disabled and the client enters Maintenance", async () => {
    const f = await setup();
    const start = await begin(f, await legacyParameters(f));
    expect(start.response.status).toBe(200);
    await f.setClient((value) => ({ ...value, status: ClientStatus.Maintenance }));
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    const before = f.state.reads;
    expect((await confirm(f, start.xsrf)).status).toBe(303);
    expect(f.state.reads).toBe(before);
    expect(await rootStatus(f)).toBe("terminated");
    expect(f.cookies.get("global_session")).toBe("");
  });

  it("cancel consumes the confirmation, stays on IAM, and preserves the root and access token", async () => {
    const f = await setup();
    const before = await f.oidcState.snapshot();
    const start = await begin(f);
    const oldCookies = new Map(f.cookies);
    const response = await confirm(f, start.xsrf, false);
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe("/oidc/session/end/cancelled");
    const page = await f.request("/oidc/session/end/cancelled?ui_locales=en");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain(
      "<h1>Sign out cancelled</h1><p>You are still signed in to IAM. You may close this window.</p>",
    );
    expect(response.headers.getSetCookie().some((value) => value.startsWith("global_session="))).toBe(false);
    expect(f.cookies.get("global_session")).toBe(f.rootToken);
    expect(await rootStatus(f)).toBe("resolved");
    expect((await use(f)).status).toBe(200);
    expect(f.reports).toContainEqual(
      expect.objectContaining({ event: "oidc_logout_effect", choice: "cancel", revocation: null }),
    );
    expect(await f.oidcState.snapshot()).toEqual(before);
    f.cookies.clear();
    oldCookies.forEach((value, key) => {
      f.cookies.set(key, value);
    });
    expect((await confirm(f, start.xsrf)).status).toBe(400);
    expect(await rootStatus(f)).toBe("resolved");
  });
  it("rejects tampered forms and unsafe destinations, then supports cancel and confirm in the same session", async () => {
    const f = await setup();
    const start = await begin(f);
    expect(start.html).toContain("确认退出");
    const tampered = await confirm(f, "invalid");
    expect(tampered.status).toBe(400);
    expect((await tampered.json()).error).toBe("invalid_request");
    expect(tampered.headers.get("Location")).toBeNull();

    const unsafe = await begin(f, f.logoutParameters({ post_logout_redirect_uri: "https://evil.example" }));
    expect(unsafe.response.status).toBe(400);
    expect(unsafe.response.headers.get("Location")).toBeNull();
    expect(JSON.parse(unsafe.html).error).toBe("invalid_request");
    expect(f.cookies.get("global_session")).toBe(f.rootToken);
    expect((await use(f)).status).toBe(200);

    const cancel = await confirm(f, (await begin(f)).xsrf, false, { logout: "no" });
    expect(cancel.headers.get("Location")).toBe("/oidc/session/end/cancelled");
    expect(f.cookies.get("global_session")).toBe(f.rootToken);
    expect((await use(f)).status).toBe(200);

    const logout = await confirm(f, (await begin(f)).xsrf);
    const redirect = new URL(postLogoutRedirectUri);
    redirect.searchParams.set("state", logoutState);
    expect(logout.headers.get("Location")).toBe(redirect.href);
    expect(logout.headers.getSetCookie()).toContainEqual(expect.stringMatching(/^global_session=;.*Max-Age=0/iu));
    expect((await use(f)).status).toBe(401);
  });

  it("uses the root at confirm rather than the root shown by the confirmation page", async () => {
    const f = await setup();
    const start = await begin(f);
    const replacement = await f.login();
    const response = await confirm(f, start.xsrf);
    expect(response.status).toBe(303);
    expect(await rootStatus(f)).toBe("resolved");
    expect(await rootStatus(f, replacement)).toBe("terminated");
    expect((await use(f)).status).toBe(200);
  });
  it.each(["begin", "confirm"])(
    "rejects a hint for a different subject at %s and preserves both sessions",
    async (phase) => {
      const f = await setup();
      const start = phase === "confirm" ? await begin(f, await legacyParameters(f)) : null;
      if (start) expect(start.response.status).toBe(200);
      const { subjectIdentifier: otherSubject } = await seedUser(f.scope.db);
      const otherRoot = await createTestUserSession(f.kernel, f.operations, otherSubject);
      f.cookies.set("global_session", otherRoot);
      const otherTokens = await issueTokens(f);
      const response = start
        ? await confirm(f, start.xsrf)
        : await f.request(`/oidc/session/end?${f.logoutParameters()}`);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        error: "invalid_request",
        error_description: "id_token_hint does not match the current session",
      });
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(f.cookies.get("global_session")).toBe(otherRoot);
      expect(f.reports).toEqual([]);
      const userInfo = await use(f, otherTokens.access_token);
      expect(userInfo.status).toBe(200);
      expect(await userInfo.json()).toMatchObject({ sub: otherSubject });
      expect((await use(f)).status).toBe(200);

      if (start) {
        f.cookies.set("global_session", f.rootToken);
        const replay = await confirm(f, start.xsrf);
        expect(replay.status).toBe(400);
        expect((await use(f)).status).toBe(200);
      }
    },
  );
  it("allows already observed UserInfo to finish but rejects new derived access after root termination", async () => {
    const f = await setup();
    const start = await begin(f);

    f.scope.afterNext("resolveClient", async () => {
      const response = await confirm(f, start.xsrf);
      expect(response.status).toBe(303);
    });
    const inFlight = await use(f);
    expect(inFlight.status).toBe(200);
    expect((await use(f)).status).toBe(401);
    expect(await rootStatus(f)).toBe("terminated");
    // A fresh authorization must not silently reuse the old root.
    f.cookies.set("global_session", f.rootToken);
    const next = await f.authorize({ prompt: "none" });
    expect(new URL(next.headers.get("Location")!).searchParams.get("error")).toBe("login_required");
  });
  it("rejects unsafe logout parameters locally and preserves the root", async () => {
    const f = await setup();
    for (const caseName of [
      "hint",
      "client",
      "redirect",
      "no-client-or-hint",
      "no-hint-unregistered",
      "duplicate",
      "locales",
    ]) {
      const params = f.logoutParameters();
      if (caseName === "hint") params.set("id_token_hint", "invalid");
      if (caseName === "client") params.set("client_id", "other-client");
      if (caseName === "redirect") params.set("post_logout_redirect_uri", "https://evil.example");
      if (caseName === "no-client-or-hint") {
        params.delete("id_token_hint");
        params.delete("client_id");
      }
      if (caseName === "no-hint-unregistered") {
        params.delete("id_token_hint");
        params.set("post_logout_redirect_uri", "https://evil.example");
      }
      if (caseName === "duplicate") params.append("state", "other");
      if (caseName === "locales") {
        params.append("ui_locales", "zh");
        params.append("ui_locales", "en");
      }
      const start = await begin(f, params);
      expect(start.response.status).toBe(400);
      expect(start.response.headers.get("Location")).toBeNull();
      expect(JSON.parse(start.html).error).toBe("invalid_request");
      expect(start.response.headers.getSetCookie()).toEqual([]);
      expect(await rootStatus(f)).toBe("resolved");
    }
  });
  it("requires a registered OIDC client for a hintless logout redirect", async () => {
    const f = await setup();
    const parameters = new URLSearchParams({
      client_id: "unknown-client",
      post_logout_redirect_uri: postLogoutRedirectUri,
    });
    const unknownClient = await begin(f, parameters);
    expect(unknownClient.response.status).toBe(400);
    expect(unknownClient.response.headers.get("Location")).toBeNull();
    expect(JSON.parse(unknownClient.html).error).toBe("invalid_client");

    await f.setClient((value) => ({ ...value, ssoEnabled: false, ssoConfig: null }));
    parameters.set("client_id", f.clientId);
    const nonOidcClient = await begin(f, parameters);
    expect(nonOidcClient.response.status).toBe(400);
    expect(nonOidcClient.response.headers.get("Location")).toBeNull();
    expect(JSON.parse(nonOidcClient.html).error).toBe("invalid_client");
    expect(f.cookies.get("global_session")).toBe(f.rootToken);
    expect(await rootStatus(f)).toBe("resolved");
  });
  it("rejects mismatched logout confirmations and preserves the valid root", async () => {
    const f = await setup();
    for (const caseName of ["xsrf", "browser", "handle", "expiry"]) {
      const start = await begin(f);
      const cookies = new Map(f.cookies);
      if (caseName === "browser") f.cookies.set("oidc_logout_binding", "b".repeat(43));
      if (caseName === "handle") f.cookies.set("oidc_logout_request", "c".repeat(43));
      if (caseName === "expiry") await f.oidcState.patchLogout(f.cookies.get("oidc_logout_request")!, { expiresAt: 1 });
      const response = await confirm(f, caseName === "xsrf" ? "a".repeat(43) : start.xsrf);
      expect(response.status).toBe(400);
      expect(await rootStatus(f)).toBe("resolved");
      cookies.forEach((value, key) => {
        f.cookies.set(key, value);
      });
      if (caseName !== "expiry") expect((await confirm(f, start.xsrf, false)).status).toBe(303);
    }
  });
  it("preserves recoverable Cookies on logout dependency failures", async () => {
    const f = await setup();
    for (const caseName of ["root", "configuration", "state", "corrupt"]) {
      const start = await begin(f);
      if (caseName === "root") f.scope.failNext("resolveUser");
      if (caseName === "configuration") f.state.clientFailure = true;
      if (caseName === "state") f.oidcState.failQuery("protocol_transient_state");
      if (caseName === "corrupt") await f.oidcState.patchLogout(f.cookies.get("oidc_logout_request")!, { state: 123 });
      const response = await confirm(f, start.xsrf);
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("3");
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(f.cookies.get("global_session")).toBe(f.rootToken);
      f.state.clientFailure = false;
      expect(await rootStatus(f)).toBe("resolved");
    }
  });
  it.each([false, true])(
    "reports revocation uncertainty after execution=%s without claiming logout or clearing cookies",
    async (after) => {
      const f = await setup();
      const start = await begin(f);
      f.scope.failNext("revoke", after);
      const response = await confirm(f, start.xsrf);
      expect(response.status).toBe(503);
      expect(response.headers.getSetCookie()).toEqual([]);
      expect(await rootStatus(f)).toBe(after ? "terminated" : "resolved");
      expect(f.reports).toContainEqual(
        expect.objectContaining({
          event: "oidc_logout_effect",
          revocation: expect.objectContaining({ status: "unknown" }),
        }),
      );
    },
  );
  it.each(["id_token_hint", "client_id"] as const)(
    "redirects immediately with %s and a stale session cookie without saving a confirmation",
    async (identifier) => {
      const f = await setup();
      const parameters = f.logoutParameters();
      parameters.delete(identifier === "id_token_hint" ? "client_id" : "id_token_hint");
      f.cookies.set("global_session", "missing");
      const before = await f.oidcState.snapshot();

      const start = await begin(f, parameters);
      const target = new URL(postLogoutRedirectUri);
      target.searchParams.set("state", logoutState);
      expect(start.response.status).toBe(303);
      expect(start.response.headers.get("Location")).toBe(target.href);
      expect(start.html).toBe("");
      expect(start.response.headers.getSetCookie()).toEqual([expect.stringMatching(/^global_session=;.*Max-Age=0/iu)]);
      expect(await f.oidcState.snapshot()).toEqual(before);
      expect(await rootStatus(f)).toBe("resolved");
      expect(f.reports).toContainEqual(
        expect.objectContaining({ event: "oidc_logout_effect", choice: "confirm", revocation: null }),
      );
    },
  );
  it("redirects straight to local success with no active session or RP redirect", async () => {
    const f = await setup();
    f.cookies.delete("global_session");
    const before = await f.oidcState.snapshot();
    const start = await begin(f, new URLSearchParams());
    expect(start.response.status).toBe(303);
    expect(start.response.headers.get("Location")).toBe("/oidc/session/end/success");
    expect(start.response.headers.getSetCookie()).toEqual([]);
    expect(start.html).toBe("");
    expect(await f.oidcState.snapshot()).toEqual(before);
  });
  it("preserves the redirect accepted at begin when registered destinations change during confirmation", async () => {
    const f = await setup();
    const start = await begin(f);
    expect(start.response.status).toBe(200);
    await f.setClient((value) => ({
      ...value,
      ssoConfig:
        value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
          ? { ...value.ssoConfig, postLogoutRedirectUris: [] }
          : value.ssoConfig,
    }));
    const response = await confirm(f, start.xsrf);
    expect(response.status).toBe(303);
    const target = new URL(postLogoutRedirectUri);
    target.searchParams.set("state", logoutState);
    expect(response.headers.get("Location")).toBe(target.href);
  });
  it("accepts expired hints from current/previous server keys; rejects wrong issuer, audience, signature and algorithms", async () => {
    const f = await setup();
    const claims = {
      iss: "https://iam.example/oidc",
      aud: f.clientId,
      sub: f.subjectIdentifier,
      exp: 1,
      iat: 0,
    };
    expect((await begin(f, f.logoutParameters({ id_token_hint: await f.signing.sign(claims) }))).response.status).toBe(
      200,
    );
    const { previousJwkJson } = ssoSigningKeyJson();
    const previous = createOidcSigningKeys({ currentJwkJson: previousJwkJson });
    const hintFromPrevious = await previous.sign(claims);
    expect((await begin(f, f.logoutParameters({ id_token_hint: hintFromPrevious }))).response.status).toBe(200);
    const [header, payload, signature] = hintFromPrevious.split(".");
    if (!header || !payload || !signature) throw new Error("Missing ID Token segments");
    const invalidSignature = signature.startsWith("A") ? `B${signature.slice(1)}` : `A${signature.slice(1)}`;
    for (const hint of [
      await f.signing.sign({ ...claims, iss: "https://evil.example" }),
      await f.signing.sign({ ...claims, aud: "other" }),
      `${header}.${payload}.${invalidSignature}`,
      `${Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url")}.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`,
    ]) {
      expect((await begin(f, f.logoutParameters({ id_token_hint: hint }))).response.status).toBe(400);
    }
  });
  it("preserves ui_locales across logout confirmation, cancel, skip-confirm success, and confirm errors", async () => {
    const f = await setup();

    const skip = await begin(f, new URLSearchParams({ id_token_hint: f.tokens.id_token, ui_locales: "fr en-US" }));
    expect(skip.response.status).toBe(303);
    expect(skip.response.headers.get("Location")).toBe("/oidc/session/end/success?ui_locales=en");
    const skipPage = await f.request(skip.response.headers.get("Location") ?? "");
    expect(await skipPage.text()).toContain("<h1>Signed out</h1>");

    const f2 = await setup();
    const cancelStart = await begin(f2, new URLSearchParams({ ui_locales: "en" }));
    expect(cancelStart.response.status).toBe(200);
    expect(cancelStart.html).toContain("<h1>Sign out</h1>");
    const cancelled = await confirm(f2, cancelStart.xsrf, false);
    expect(cancelled.status).toBe(303);
    expect(cancelled.headers.get("Location")).toBe("/oidc/session/end/cancelled?ui_locales=en");

    const confirmStart = await begin(f2, new URLSearchParams({ ui_locales: "en" }));
    const confirmed = await confirm(f2, confirmStart.xsrf, true);
    expect(confirmed.status).toBe(303);
    expect(confirmed.headers.get("Location")).toBe("/oidc/session/end/success?ui_locales=en");

    const f3 = await setup();
    const legacy = await legacyParameters(f3);
    legacy.set("ui_locales", "en");
    const errorStart = await begin(f3, legacy);
    expect(errorStart.response.status).toBe(200);
    const { subjectIdentifier: otherSubject } = await seedUser(f3.scope.db);
    f3.cookies.set("global_session", await createTestUserSession(f3.kernel, f3.operations, otherSubject));
    const mismatch = await f3.request("/oidc/session/end/confirm", {
      method: "POST",
      headers: { Accept: "text/html", "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ xsrf: errorStart.xsrf, logout: "yes" }),
    });
    expect(mismatch.status).toBe(400);
    expect(await mismatch.text()).toContain("<h1>Authentication request failed</h1>");

    const f4 = await setup();
    const unsupported = await begin(f4, new URLSearchParams({ id_token_hint: f4.tokens.id_token, ui_locales: "fr" }));
    expect(unsupported.response.status).toBe(303);
    expect(unsupported.response.headers.get("Location")).toBe("/oidc/session/end/success");
  });
});
