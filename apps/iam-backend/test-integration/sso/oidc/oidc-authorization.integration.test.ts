import { expect, test } from "bun:test";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OidcTokenEndpointAuthMethod,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { oidcFixture as fixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

function responseCode(response: Response) {
  const location = redirectLocation(response);
  return location.searchParams.get("code") ?? new URLSearchParams(location.hash.slice(1)).get("code");
}

function redirectLocation(response: Response, base?: string) {
  const location = response.headers.get("Location");
  if (!location) throw new Error("Expected an authorization redirect");
  return new URL(location, base);
}

test.each(["https://internal.example", "https://public.example"])(
  "OIDC login stays on requesting entry %s",
  async (origin) => {
    const f = await fixture(redisHarness());
    try {
      const response = await f.request(`${origin}/oidc/auth?${f.parameters()}`);
      expect(response.status).toBe(302);
      const location = response.headers.get("Location")!;
      expect(location).toStartWith("/portal/login?");
      const target = new URL(location, origin);
      expect(target.origin).toBe(origin);
      const guard = await f.request(`/oidc/login-guard?${target.searchParams}`);
      const decision = await guard.json();
      expect(decision).toEqual({ decision: "login", clientCode: f.clientId, clientName: "OIDC application" });
    } finally {
      await f.close();
    }
  },
);

test.each([
  { method: "GET", mode: "query", issuer: "https://iam.internal/oidc" },
  { method: "POST", mode: "fragment", issuer: "https://iam.example/oidc" },
  { method: "POST", mode: "form_post", issuer: "https://iam.internal/oidc" },
])("OIDC $method $mode binds authorization to the configured issuer", async ({ method, mode, issuer }) => {
  const f = await fixture(redisHarness(), { issuer });
  try {
    await f.login();
    expect(f.state.reads).toBe(1);
    const before = { reads: f.state.reads, acquisitions: f.state.acquisitions };
    const response = await f.authorize(
      {
        response_mode: mode,
        nonce: "nonce-1",
        ui_locales: "en-GB zh",
        state: 'state<&"',
        scope: "openid profile phone iam:employments iam:authorization",
      },
      method,
    );
    const body = await response.text();
    expect(response.status).toBe(mode === "form_post" ? 200 : 303);
    expect(f.state.reads - before.reads).toBe(0);
    expect(f.state.acquisitions - before.acquisitions).toBe(1);
    const code = mode === "form_post" ? /name="code" value="([^"]+)"/u.exec(body)?.[1] : responseCode(response);
    expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    const record = await f.oidcState.readCode(f.clientId, code!);
    expect(record).toMatchObject({
      issuer,
      nonce: "nonce-1",
      state: 'state<&"',
      responseMode: mode,
      protocol: "oidc",
      codeChallengeMethod: "S256",
    });
    expect(record?.scope).toBe("openid profile phone iam:employments iam:authorization");
    const expiration = await f.oidcState.codeExpiry(f.clientId, code!);
    expect(expiration).toBe(record!.expiresAt);
    const other = await f.oidcState.readCode("other-client", code!);
    expect(other).toBeNull();
    if (mode === "form_post") {
      const csp = response.headers.get("Content-Security-Policy");
      expect(csp).toContain("script-src 'sha256-");
      expect(csp).toContain("style-src 'sha256-");
      expect(csp).not.toContain("unsafe-inline");
      expect(body).toContain('<html lang="en">');
      expect(body).toContain(`name="iss" value="${issuer}"`);
      expect(body).toContain('method="post" action="https://rp.example/callback"');
      expect(body).toContain("state&lt;&amp;&quot;");
    } else {
      const location = new URL(response.headers.get("Location")!);
      const params = mode === "query" ? location.searchParams : new URLSearchParams(location.hash.slice(1));
      expect(params.get("iss")).toBe(issuer);
    }
  } finally {
    await f.close();
  }
});

test("OIDC form_post preserves ui_locales through interactive login without sending it to the RP", async () => {
  const f = await fixture(redisHarness());
  try {
    const first = await f.authorize({ response_mode: "form_post", ui_locales: "fr en" }, "POST");
    expect(first.status).toBe(302);
    const search = redirectLocation(first, f.issuer).search;
    expect(search).not.toContain("ui_locales");
    await f.login();
    const resumed = await f.request(`/oidc/resume${search}`, { headers: { "Accept-Language": "zh" } });
    expect(resumed.status).toBe(200);
    const html = await resumed.text();
    expect(html).toContain('<html lang="en">');
    expect(html).toContain('name="code"');
    expect(html).not.toContain("ui_locales");
  } finally {
    await f.close();
  }
});

test("OIDC continuation keeps accepted parameters, including large max_age, and consumes once", async () => {
  const f = await fixture(redisHarness());
  try {
    const state = "__IAM_MAX_AGE__";
    const first = await f.authorize({
      nonce: "bound",
      response_mode: "fragment",
      max_age: "9007199254740991",
      state,
    });
    expect(first.status).toBe(302);
    expect(first.headers.get("set-cookie")).toContain("HttpOnly");
    const bindingCookies = first.headers
      .getSetCookie()
      .filter((cookie) => cookie.startsWith("oidc_interaction_binding="));
    expect(bindingCookies).toEqual([
      expect.stringMatching(/^oidc_interaction_binding=; Max-Age=0; Path=\/oidc;/u),
      expect.stringMatching(/^oidc_interaction_binding=.+; Path=\/; HttpOnly; Secure; SameSite=Lax$/u),
    ]);
    const handle = new URL(first.headers.get("Location")!, "https://internal.example").searchParams.get("oidcReturn")!;
    const guard = await f.request(`/oidc/login-guard?oidcReturn=${handle}`);
    const decision = await guard.json();
    expect(decision).toEqual({ decision: "login", clientCode: f.clientId, clientName: "OIDC application" });
    await f.login();
    await f.setClient((value) => ({
      ...value,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Confidential,
        redirectUris: ["https://new-rp.example/cb"],
        postLogoutRedirectUris: [],
        allowedScopes: [OidcScope.OpenId],
      },
    }));
    const resume = await f.request(
      `/oidc/resume?oidcReturn=${handle}&redirect_uri=https://attacker.example&scope=openid&nonce=changed`,
    );
    expect(resume.status).toBe(303);
    expect(new URL(resume.headers.get("Location")!).origin).toBe("https://rp.example");
    const record = await f.oidcState.readCode(f.clientId, responseCode(resume)!);
    expect(record).toMatchObject({
      nonce: "bound",
      scope: "openid profile",
      responseMode: "fragment",
      maxAge: Number.MAX_SAFE_INTEGER,
      state,
    });
    const replay = await f.request(`/oidc/resume?oidcReturn=${handle}`);
    expect(replay.status).toBe(400);
    const fresh = await f.authorize();
    expect(fresh.status).toBe(400);
    expect(fresh.headers.get("Location")).toBeNull();
  } finally {
    await f.close();
  }
});

test("OIDC form_post omits state from both success and parameter error when it was absent", async () => {
  const f = await fixture(redisHarness());
  try {
    await f.login();
    const parameters = f.parameters({ response_mode: "form_post", max_age: "" });
    parameters.delete("state");
    const invalid = await f.request(`/oidc/auth?${parameters}`);
    expect(invalid.status).toBe(200);
    expect(invalid.headers.get("Cache-Control")).toBe("no-store");
    expect(invalid.headers.get("Pragma")).toBe("no-cache");
    const errorForm = await invalid.text();
    expect(errorForm).toContain('name="error" value="invalid_request"');
    expect(errorForm).not.toContain('name="state"');

    parameters.set("max_age", "300");
    const valid = await f.request(`/oidc/auth?${parameters}`);
    expect(valid.status).toBe(200);
    const form = await valid.text();
    expect(form).toContain(`name="iss" value="${f.issuer}"`);
    expect(form).not.toContain('name="state"');
    const code = /name="code" value="([^"]+)"/u.exec(form)?.[1];
    if (!code) throw new Error("Expected an issued Code");
    const record = await f.oidcState.readCode(f.clientId, code);
    expect(record).toMatchObject({ maxAge: 300 });
    expect(record).not.toHaveProperty("state");
  } finally {
    await f.close();
  }
});

test("OIDC native form_post uses the registered scheme in the callback CSP", async () => {
  const f = await fixture(redisHarness());
  try {
    const redirectUri = "com.example.app:/callback";
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return { ...value, ssoConfig: { ...value.ssoConfig, redirectUris: [redirectUri] } };
    });
    await f.login();
    const response = await f.authorize({ redirect_uri: redirectUri, response_mode: "form_post" });
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Security-Policy")).toContain("form-action com.example.app:;");
    const form = await response.text();
    expect(form).toContain(`action="${redirectUri}"`);
    expect(form).toMatch(/name="code" value="[^"]+"/u);
  } finally {
    await f.close();
  }
});

test("OIDC Confidential optional PKCE rejects partial and non-S256 authorization proofs", async () => {
  const f = await fixture(redisHarness());
  try {
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return {
        ...value,
        ssoConfig: { ...value.ssoConfig, clientType: OidcClientType.Confidential, pkceRequired: false },
      };
    });
    for (const removed of ["code_challenge", "code_challenge_method", null]) {
      const parameters = f.parameters();
      if (removed === null) parameters.set("code_challenge_method", "plain");
      else parameters.delete(removed);
      const response = await f.request(`/oidc/auth?${parameters}`);
      expect(response.status).toBe(303);
      const callback = new URL(response.headers.get("Location")!);
      expect(callback.searchParams.get("error")).toBe("invalid_request");
    }
    expect(await f.oidcState.snapshot()).toEqual([]);
  } finally {
    await f.close();
  }
});

const freshParameters: Array<Record<string, string>> = [{ prompt: "login" }, { max_age: "0" }];

test("two forced logins stay independent while a normal request can reuse the same root", async () => {
  const f = await fixture(redisHarness());
  try {
    const first = redirectLocation(await f.authorize({ prompt: "login", state: "A" }), f.issuer);
    const second = redirectLocation(await f.authorize({ max_age: "0", state: "B" }), f.issuer);
    const ordinary = redirectLocation(await f.authorize(), f.issuer);
    const guard = async (url: URL) => (await f.request(`/oidc/login-guard${url.search}`)).json();
    const resume = (url: URL) => f.request(`/oidc/resume${url.search}`);
    for (const tab of [first, second]) expect(await guard(tab)).toMatchObject({ decision: "login" });
    const token = await f.login();
    await f.bindLogin(first);
    expect(await guard(first)).toMatchObject({ decision: "continue" });
    expect(await guard(second)).toMatchObject({ decision: "login" });
    expect(redirectLocation(await resume(second)).searchParams.get("error")).toBe("login_required");
    expect(responseCode(await resume(ordinary))).toBeTruthy();
    await f.login();
    expect(await guard(first)).toMatchObject({ error: "invalid_request" });
    expect(redirectLocation(await resume(first)).searchParams.get("error")).toBe("login_required");
    f.cookies.set("global_session", token);
    const responses = await Promise.all([resume(first), resume(first)]);
    expect(responses.map((response) => response.status).sort()).toEqual([303, 400]);
    const result = responses.find((response) => response.status === 303);
    if (!result) throw new Error("Expected one successful resume");
    expect(responses.find((response) => response.status === 400)?.headers.has("Location")).toBe(false);
    expect(responseCode(result)).toBeTruthy();
    expect(redirectLocation(result).searchParams.get("state")).toBe("A");
    expect((await resume(first)).status).toBe(400);
  } finally {
    await f.close();
  }
});

test("login finishing after its deadline cannot bind, resume or extend the request", async () => {
  const f = await fixture(redisHarness(), { ttl: { code: 30, continuation: 1 } });
  try {
    const login = redirectLocation(await f.authorize({ prompt: "login" }), f.issuer);
    const handle = login.searchParams.get("oidcReturn");
    const binding = f.cookies.get("oidc_interaction_binding");
    if (!handle || !binding) throw new Error("Expected a bound OIDC continuation");
    const prepare = () => f.oidcLogin.forIssuer(f.issuer).prepareLogin(handle, binding);
    const complete = await prepare();
    const token = await f.login();
    const root = await f.kernel.run((sessions) => sessions.resolveUserSession(token));
    if (root.status !== "resolved") throw new Error("Expected root");
    await Bun.sleep(1100);
    expect(await captureRejection(complete(root.value.userSession.userSessionId))).toMatchObject({
      errorCode: "invalid_request",
    });
    expect(await captureRejection(prepare())).toMatchObject({ errorCode: "invalid_request" });
    expect((await f.request(`/oidc/resume${login.search}`)).status).toBe(400);
  } finally {
    await f.close();
  }
});

test("a concurrent login prevents a stale reusable resume from issuing a code", async () => {
  const f = await fixture(redisHarness());
  try {
    const login = redirectLocation(await f.authorize(), f.issuer);
    await f.login();
    f.scope.afterNext("open", async () => {
      await f.login();
      await f.bindLogin(login);
    });
    const resume = () => f.request(`/oidc/resume${login.search}`);
    const stale = await resume();
    expect(stale.status).toBe(400);
    expect(stale.headers.has("Location")).toBe(false);
    expect(responseCode(await resume())).toBeTruthy();
  } finally {
    await f.close();
  }
});

test("a bound login cannot be resumed after root revocation", async () => {
  const f = await fixture(redisHarness());
  try {
    const login = redirectLocation(await f.authorize({ prompt: "login" }), f.issuer);
    const token = await f.login();
    await f.bindLogin(login);
    await f.kernel.run(async (sessions) => {
      const root = await sessions.resolveUserSession(token);
      if (root.status !== "resolved") throw new Error("Expected root");
      await sessions.revokeObservedUserSession(root.value);
    });
    const result = await f.request(`/oidc/resume${login.search}`);
    expect(result.status).toBe(400);
    expect(await result.json()).toMatchObject({ error: "login_required" });
  } finally {
    await f.close();
  }
});

const reauthenticationParameters: Record<string, string>[] = [...freshParameters, { max_age: "1" }];
test.each(reauthenticationParameters)("OIDC validates authentication on the same root for %p", async (parameters) => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    if (parameters.max_age === "1") await Bun.sleep(1100);
    const first = await f.authorize(parameters);
    expect(first.status).toBe(302);
    const login = redirectLocation(first, f.issuer);
    expect(login.pathname).toBe("/portal/login");
    expect(f.cookies.get("global_session")).toBe(token);
    const guard = await f.request(`/oidc/login-guard${login.search}`);
    expect(await guard.json()).toEqual({
      decision: "login",
      clientCode: f.clientId,
      clientName: "OIDC application",
      reauth: true,
    });
    const resume = () => f.request(`/oidc/resume${login.search}`);
    expect(redirectLocation(await resume()).searchParams.get("error")).toBe("login_required");
    const refreshed = await f.kernel.run(async (sessions) => {
      const root = await sessions.resolveUserSession(token);
      if (root.status !== "resolved") throw new Error("Test session unavailable");
      return await sessions.reauthenticateObservedUserSession(root.value, ["sms"]);
    });
    expect(refreshed.status).toBe("reauthenticated");
    if (parameters.max_age !== "1") {
      expect(redirectLocation(await resume()).searchParams.get("error")).toBe("login_required");
      await f.bindLogin(login);
    }
    expect(await (await f.request(`/oidc/login-guard${login.search}`)).json()).toMatchObject({ decision: "continue" });
    expect(responseCode(await resume())).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    expect(f.cookies.get("global_session")).toBe(token);
  } finally {
    await f.close();
  }
});

test.each(["a refreshed root", "a root from another tab"])(
  "OIDC login guard, WeChat QR and resume require fresh authentication after max_age passes for %s",
  async (scenario) => {
    const f = await fixture(redisHarness());
    try {
      const refreshedRoot = scenario === "a refreshed root";
      if (refreshedRoot) await f.login();
      const first = await f.authorize({ max_age: "1", ...(refreshedRoot ? { prompt: "login" } : {}) });
      expect(first.status).toBe(302);
      const login = redirectLocation(first, f.issuer);
      const handle = login.searchParams.get("oidcReturn");
      const browserBinding = f.cookies.get("oidc_interaction_binding");
      if (!handle || !browserBinding) throw new Error("Continuation required");
      const token = f.cookies.get("global_session") ?? (await f.login());
      const refresh = () =>
        f.kernel.run(async (sessions) => {
          const root = await sessions.resolveUserSession(token);
          if (root.status !== "resolved") throw new Error("Test session unavailable");
          return await sessions.reauthenticateObservedUserSession(root.value, ["sms"]);
        });
      if (refreshedRoot) {
        expect((await refresh()).status).toBe("reauthenticated");
        await f.bindLogin(login);
      }
      const guard = () => f.request(`/oidc/login-guard${login.search}`);
      expect(await (await guard()).json()).toMatchObject({ decision: "continue" });

      await Bun.sleep(1100);
      const stale = await guard();
      expect(await stale.json()).toMatchObject({ decision: "login", reauth: true });
      expect(f.cookies.get("global_session")).toBe(token);
      const inspected = await f.oidcLogin
        .forIssuer(f.issuer)
        .inspectLoginContinuation(handle, { browserBinding, globalSessionToken: token });
      expect(inspected).toMatchObject({ decision: "login", existingSessionToken: token });
      const resume = () => f.request(`/oidc/resume${login.search}`);
      expect(redirectLocation(await resume()).searchParams.get("error")).toBe("login_required");
      const complete = await f.oidcLogin.forIssuer(f.issuer).prepareLogin(handle, browserBinding, token);
      const refreshed = await refresh();
      if (refreshed.status !== "reauthenticated") throw new Error("Expected refreshed root");
      await complete(refreshed.value.userSession.userSessionId);
      expect(responseCode(await resume())).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    } finally {
      await f.close();
    }
  },
);

test("OIDC ID Token hints check the current account and preserve the browser session on a silent mismatch", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const hint = (sub: string) =>
      f.signing.sign({ iss: f.issuer, aud: f.clientId, sub, exp: 2_000_000_000, iat: 1_900_000_000 });
    const matching = await f.authorize({
      prompt: "none",
      max_age: "10000",
      id_token_hint: await hint(f.subjectIdentifier),
    });
    expect(responseCode(matching)).toBeTruthy();
    const otherHint = await hint("another-subject");
    const mismatch = await f.authorize({ prompt: "none", id_token_hint: otherHint });
    expect(redirectLocation(mismatch).searchParams.get("error")).toBe("login_required");
    const stale = await f.authorize({ prompt: "none", max_age: "0" });
    expect(redirectLocation(stale).searchParams.get("error")).toBe("login_required");
    const interactive = await f.authorize({ id_token_hint: otherHint });
    const login = redirectLocation(interactive, f.issuer);
    await f.bindLogin(login);
    expect(await (await f.request(`/oidc/login-guard${login.search}`)).json()).toMatchObject({
      error: "invalid_request",
    });
    const denied = await f.request(`/oidc/resume${login.search}`);
    expect(redirectLocation(denied).searchParams.get("error")).toBe("login_required");
    expect(f.cookies.get("global_session")).toBe(token);
    const matchingRequest = await f.authorize({ prompt: "login", id_token_hint: await hint(f.subjectIdentifier) });
    const matchingLogin = redirectLocation(matchingRequest, f.issuer);
    await f.login();
    await f.bindLogin(matchingLogin);
    expect(responseCode(await f.request(`/oidc/resume${matchingLogin.search}`))).toMatch(/^ac_[\w-]{43}$/u);
  } finally {
    await f.close();
  }
});

test("OIDC missing/wrong browser binding cannot use another continuation even with a valid root", async () => {
  const f = await fixture(redisHarness());
  try {
    const first = await f.authorize();
    const handle = new URL(first.headers.get("Location")!, "https://internal.example").searchParams.get("oidcReturn")!;
    const binding = f.cookies.get("oidc_interaction_binding")!;
    await f.login();
    for (const value of ["", "wrong-binding"]) {
      f.cookies.set("oidc_interaction_binding", value);
      const resume = await f.request(`/oidc/resume?oidcReturn=${handle}`);
      expect(resume.status).toBe(400);
      expect(resume.headers.get("Location")).toBeNull();
    }
    f.cookies.set("oidc_interaction_binding", binding);
    const resume = await f.request(`/oidc/resume?oidcReturn=${handle}`);
    expect(responseCode(resume)).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  } finally {
    await f.close();
  }
});

const rejectedParameters = [
  ["state", "", "invalid_request"],
  ["scope", "profile", "invalid_scope"],
  ["code_challenge_method", "plain", "invalid_request"],
  ["code_challenge", "short", "invalid_request"],
  ["code_challenge", "x".repeat(44), "invalid_request"],
  ["code_challenge", `${"x".repeat(42)}.`, "invalid_request"],
  ["nonce", "", "invalid_request"],
  ["prompt", "none login", "invalid_request"],
  ["prompt", "none extension", "invalid_request"],
  ["prompt", "none consent extension", "invalid_request"],
  ["prompt", "consent", "consent_required"],
  ["prompt", "select_account extension", "account_selection_required"],
  ["id_token_hint", "", "invalid_request"],
  ["id_token_hint", "invalid-hint", "invalid_request"],
  ["max_age", "-1", "invalid_request"],
  ["max_age", "0.5", "invalid_request"],
  ["response_type", "", "invalid_request"],
  ["response_type", "token", "unsupported_response_type"],
  ["response_mode", "jwt", "unsupported_response_mode"],
  ["request", "jwt", "request_not_supported"],
  ["request_uri", "https://attacker.example", "request_uri_not_supported"],
  ["registration", "{}", "registration_not_supported"],
] as const;
test("OIDC sends standard parameter errors to the registered origin without storing authorization state", async () => {
  const f = await fixture(redisHarness());
  try {
    for (const [key, value, error] of rejectedParameters) {
      const response = await f.authorize({ [key]: value });
      expect(response.status).toBe(303);
      const target = new URL(response.headers.get("Location")!);
      expect(target.origin).toBe("https://rp.example");
      expect(target.searchParams.get("error")).toBe(error);
    }
    expect(await f.oidcState.snapshot()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("OIDC only redirects duplicate parameter errors to a verified destination", async () => {
  const f = await fixture(redisHarness());
  try {
    const unsafeParameters: Array<Record<string, string>> = [
      { redirect_uri: "https://attacker.example/cb" },
      { client_id: "unknown" },
      { redirect_uri: "" },
    ];
    for (const params of unsafeParameters) {
      const response = await f.authorize(params);
      const body = await response.json();
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(body).toHaveProperty("error");
      expect(body).not.toHaveProperty("data");
    }
    for (const key of ["client_id", "redirect_uri"]) {
      const parameters = f.parameters();
      parameters.append(key, "duplicate");
      const duplicate = await f.request(`/oidc/auth?${parameters}`, { headers: { Accept: "text/html" } });
      expect(duplicate.status).toBe(400);
      expect(duplicate.headers.get("Location")).toBeNull();
      expect(duplicate.headers.get("Content-Type")).toStartWith("text/html");
    }
    const duplicatedState = await f.request(`/oidc/auth?${f.parameters({ state: "first" })}&state=second`);
    expect(duplicatedState.status).toBe(303);
    const stateError = redirectLocation(duplicatedState);
    expect(stateError.searchParams.get("error")).toBe("invalid_request");
    expect(stateError.searchParams.has("state")).toBe(false);

    const duplicatedLocale = await f.request(`/oidc/auth?${f.parameters({ ui_locales: "zh" })}&ui_locales=en`);
    expect(duplicatedLocale.status).toBe(303);
    const localeError = redirectLocation(duplicatedLocale);
    expect(localeError.searchParams.get("error")).toBe("invalid_request");
    expect(localeError.searchParams.get("error_description")).toBe("Duplicate parameter: ui_locales");

    const duplicatedMode = await f.request(
      `/oidc/auth?${f.parameters({ response_mode: "fragment", state: "first" })}&response_mode=form_post`,
    );
    expect(duplicatedMode.status).toBe(303);
    const modeError = redirectLocation(duplicatedMode);
    expect(modeError.hash).toBe("");
    expect(modeError.searchParams.get("error")).toBe("invalid_request");
    expect(modeError.searchParams.get("state")).toBe("first");
    const encoding = await f.request("/oidc/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(encoding.status).toBe(400);
    const records = await f.oidcState.snapshot();
    expect(records).toEqual([]);
  } finally {
    await f.close();
  }
});

test("OIDC unknown/disabled parameter compatibility, optional nonce and exact Discovery CORS", async () => {
  const f = await fixture(redisHarness());
  try {
    await f.login();
    await f.setClient((value) => ({
      ...value,
      ssoConfig:
        value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
          ? { ...value.ssoConfig, allowedScopes: [OidcScope.OpenId, OidcScope.Profile] }
          : null,
    }));
    const response = await f.authorize({
      claims: "not-json",
      resource: "bad-resource",
      unknown: "ignored",
      prompt: "extension extension",
      scope: "openid profile openid email offline_access address phone",
      max_age: "100",
    });
    const record = await f.oidcState.readCode(f.clientId, responseCode(response)!);
    expect(record?.nonce).toBeUndefined();
    expect(record?.scope).toBe("openid profile");
    const plain = await f.request("/oidc/.well-known/openid-configuration");
    expect(plain.headers.get("Access-Control-Allow-Origin")).toBe("*");
    const discovery = await plain.json();
    expect(discovery).toMatchObject({
      issuer: "https://iam.example/oidc",
      authorization_endpoint: "https://iam.example/oidc/auth",
      response_modes_supported: ["query", "fragment", "form_post"],
      claims_parameter_supported: false,
      claims_supported: expect.arrayContaining(["sid"]),
      code_challenge_methods_supported: ["S256"],
    });
    expect(discovery).not.toHaveProperty("token_endpoint");
    expect(discovery).not.toHaveProperty("revocation_endpoint");
    expect(discovery).not.toHaveProperty("introspection_endpoint");
    const cors = await f.request("/oidc/.well-known/openid-configuration", {
      method: "OPTIONS",
      headers: { Origin: "https://rp.example", "Access-Control-Request-Method": "GET" },
    });
    expect(cors.status).toBe(204);
    expect(cors.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(cors.headers.get("Access-Control-Allow-Credentials")).toBeNull();
    expect(cors.headers.get("Access-Control-Allow-Methods")).toBe("GET");
    const authCors = await f.authorize();
    expect(authCors.headers.get("Access-Control-Allow-Origin")).toBeNull();
    for (const clientType of [OidcClientType.Public, OidcClientType.Confidential]) {
      await f.setClient((value) => ({
        ...value,
        ssoConfig: {
          protocol: ClientSsoProtocol.Oidc,
          clientType,
          redirectUris: ["https://rp.example/callback"],
          postLogoutRedirectUris: [],
          allowedScopes: [OidcScope.OpenId],
        },
      }));
      const metadata = await f.oidc!.forIssuer(f.issuer).clientMetadata(f.clientId);
      const methods =
        clientType === OidcClientType.Public
          ? [OidcTokenEndpointAuthMethod.None]
          : [OidcTokenEndpointAuthMethod.ClientSecretBasic, OidcTokenEndpointAuthMethod.ClientSecretPost];
      expect(metadata.token_endpoint_auth_methods).toEqual(methods);
      expect(metadata.token_endpoint_auth_method).toBe(methods[0]);
      const authorization = await f.authorize({ scope: "openid" });
      expect(responseCode(authorization)).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    }
  } finally {
    await f.close();
  }
});

test("OIDC transient dependency failures preserve cookies/continuation, maintenance is distinct, disabled roots do not recover", async () => {
  const f = await fixture(redisHarness());
  try {
    const initial = await f.authorize();
    const handle = new URL(initial.headers.get("Location")!, "https://internal.example").searchParams.get(
      "oidcReturn",
    )!;
    await f.login();
    await f.scope.setPermission(f.subjectIdentifier, "unknown");
    const transient = await f.request(`/oidc/resume?oidcReturn=${handle}`);
    expect(transient.status).toBe(503);
    expect(transient.headers.get("set-cookie")).toBeNull();
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.setClient((value) => ({ ...value, status: ClientStatus.Maintenance }));
    const maintenance = await f.request(`/oidc/resume?oidcReturn=${handle}`);
    expect(maintenance.status).toBe(503);
    const maintenanceBody = await maintenance.json();
    expect(maintenanceBody).toMatchObject({ error_description: "Client is under maintenance" });
    await f.setClient((value) => ({ ...value, status: ClientStatus.Enable }));
    const resumed = await f.request(`/oidc/resume?oidcReturn=${handle}`);
    expect(responseCode(resumed)).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    const bearer = f.cookies.get("global_session")!;
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    const disabled = await f.authorize({ prompt: "none" });
    expect(new URL(disabled.headers.get("Location")!).searchParams.get("error")).toBe("login_required");
    expect(f.cookies.get("global_session")).toBe("");
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.scope.bumpVersion(f.subjectIdentifier);
    f.cookies.set("global_session", bearer);
    const stale = await f.authorize({ prompt: "none" });
    expect(new URL(stale.headers.get("Location")!).searchParams.get("error")).toBe("login_required");
  } finally {
    await f.close();
  }
});

test("OIDC observed authorization finishes in flight; later requests reject terminated roots", async () => {
  const f = await fixture(redisHarness());
  try {
    const bearer = await f.login();
    f.scope.afterNext("open", async () => {
      await f.kernel.run(async (sessions) => {
        const root = await sessions.resolveUserSession(bearer);
        if (root.status !== "resolved") throw new Error("Root required");
        const revoked = await sessions.revokeObservedUserSession(root.value);
        expect(revoked.status).toBe("terminated");
      });
      await f.setClient((value) => ({ ...value, ssoEnabled: false }));
    });
    const inFlight = await f.authorize();
    expect(responseCode(inFlight)).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    await f.setClient((value) => ({ ...value, ssoEnabled: true }));
    const next = await f.authorize({ prompt: "none" });
    expect(new URL(next.headers.get("Location")!).searchParams.get("error")).toBe("login_required");
  } finally {
    await f.close();
  }
});

test.each([false, true])("OIDC resume survives a lost session open response (committed=%s)", async (after) => {
  const f = await fixture(redisHarness());
  try {
    const login = redirectLocation(await f.authorize(), f.issuer);
    const token = await f.login();
    const resume = () => f.request(`/oidc/resume${login.search}`);
    f.scope.failNext("open", after);
    const transient = await resume();
    expect(transient.status).toBe(503);
    expect(await transient.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(transient.headers.getSetCookie()).toEqual([]);
    expect(f.cookies.get("global_session")).toBe(token);
    const recovered = await resume();
    expect(responseCode(recovered)).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    expect(await f.scope.countRecords()).toBe(2);
    expect((await resume()).status).toBe(400);
  } finally {
    await f.close();
  }
});

test("OIDC authorization reuses a valid relationship last authorized by Custom SSO", async () => {
  const f = await fixture(redisHarness());
  try {
    const bearer = await f.login();
    const custom = await f.kernel.run(async (sessions) => {
      const root = await sessions.authenticateRoot(bearer);
      if (root.status !== "resolved") throw new Error("Root required");
      return await sessions.openClientSession(root.value, { clientId: f.clientId, protocol: "custom_sso" });
    });
    if (custom.status !== "created" && custom.status !== "reused") throw new Error("ClientSession required");
    const response = await f.authorize();
    const code = await f.oidcState.readCode(f.clientId, responseCode(response)!);
    expect(code!.clientSessionId).toBe(custom.value.clientSession.clientSessionId);
    const current = await f.kernel.run((sessions) =>
      sessions.resolveClientSessionForUse({
        clientId: f.clientId,
        clientSessionId: code!.clientSessionId,
        userSessionId: code!.userSessionId,
      }),
    );
    if (current.status !== "resolved") throw new Error("ClientSession required");
    expect(current.value.clientSession.protocol).toBe("oidc");
    expect(current.value.clientSession.expiresAt).toBeGreaterThanOrEqual(custom.value.clientSession.expiresAt);
    expect(current.value.userSession.expiresAt).toBe(custom.value.userSession.expiresAt);
  } finally {
    await f.close();
  }
});

test("OIDC login guard returns application identity without setting a cookie", async () => {
  const f = await fixture(redisHarness());
  try {
    const first = await f.authorize();
    expect(first.status).toBe(302);
    const loginUrl = new URL(first.headers.get("Location")!, f.issuer);
    const guard = await f.request(`/oidc/login-guard${loginUrl.search}`);
    expect(guard.status).toBe(200);
    expect(await guard.json()).toEqual({ decision: "login", clientCode: f.clientId, clientName: "OIDC application" });
    expect(guard.headers.getSetCookie()).toEqual([]);
  } finally {
    await f.close();
  }
});
