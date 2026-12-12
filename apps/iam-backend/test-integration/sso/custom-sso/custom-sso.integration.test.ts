import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { createClientSecretAuthenticator, createClientSnapshots } from "@backend/identity/client-snapshot";
import { SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { customSsoLocalSessionCookieName, encodeCustomSsoClientCode } from "@backend/platform/http/http";
import { computePkceS256Challenge } from "@backend/platform/runtime/pkce";
import { CustomSsoStateUnavailableError } from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import {
  ClientSsoProtocol,
  ClientStatus,
  CommonErrorCode,
  OidcClientType,
  OidcScope,
  SubjectClaim,
} from "@iam/contracts-core";
import { SUBJECT_ACCESS_DISABLED } from "@iam/contracts-core/subject-access";
import { captureRejection, createDeferredLatch } from "@iam/test-support/assertions";
import {
  businessFixture,
  createWarmSubjectFixture,
  customSsoFixture as fixture,
  useSsoRedis,
} from "../support/sso-testkit";

const redisHarness = useSsoRedis();
const pkceVerifier = "v".repeat(43);
const pkceChallenge = computePkceS256Challenge(pkceVerifier);

function expectExchangeNotAttempted(response: Response) {
  expect(response.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
}

function expectClientAuthFailure(response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
  expectExchangeNotAttempted(response);
}

test("Custom SSO exchanges a Code using an encoded Unicode Basic client", async () => {
  const client = "应用+client:é";
  const f = await businessFixture(redisHarness(), { businessClientCode: client, listen: true });
  try {
    const transport = encodeCustomSsoClientCode(client);
    const response = await f.exchange(await f.authorize(), "business-secret", "", undefined, transport);
    expect(response.status).toBe(200);
    const {
      data: { sid },
    } = await response.json();
    expect((await f.use(sid, transport)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each([
  { scenario: "matching verifier", bound: true, verifiers: [pkceVerifier], status: 200 },
  { scenario: "missing verifier", bound: true, verifiers: [], status: 400 },
  { scenario: "wrong verifier", bound: true, verifiers: ["w".repeat(43)], status: 400 },
  { scenario: "repeated verifier", bound: true, verifiers: [pkceVerifier, pkceVerifier], status: 400 },
  { scenario: "verifier without challenge", bound: false, verifiers: [pkceVerifier], status: 400 },
])("Custom SSO exchanges a Code with $scenario", async ({ bound, verifiers, status }) => {
  const f = await businessFixture(redisHarness());
  try {
    const redirectUrl = "https://app.example/callback";
    const query = new URLSearchParams({ client: "app", redirectUrl, state: "opaque-state" });
    if (bound) {
      query.set("code_challenge", pkceChallenge);
      query.set("code_challenge_method", "S256");
    }
    const authorized = await f.request(`/sso/authorize?${query}`, {
      headers: { Cookie: `global_session=${f.root}` },
    });
    expect(authorized.status).toBe(302);
    const callback = new URL(authorized.headers.get("Location") ?? "");
    expect([...callback.searchParams.keys()].sort()).toEqual(["client", "code", "redirectUrl", "state"]);
    const code = callback.searchParams.get("code") ?? "";
    const body = new URLSearchParams({ code, redirect_uri: redirectUrl });
    for (const verifier of verifiers) body.append("code_verifier", verifier);
    const exchanged = await f.request("/sso/token", {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from("app:business-secret").toString("base64")}` },
      body,
    });
    expect(exchanged.status).toBe(status);
    if (status === 200) {
      expect((await exchanged.json()).data).toEqual({
        sid: expect.any(String),
        ttl: expect.any(Number),
        subject: expect.objectContaining({ version: 5, subjectIdentifier: f.subjectIdentifier }),
        state: "opaque-state",
      });
    } else {
      const consumed = verifiers.length < 2;
      expect(exchanged.headers.get("X-IAM-Code-Consumption")).toBe(consumed ? "consumed" : "not_attempted");
      expect(exchanged.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
      expect(Boolean(await f.codes.inspectCode("app", code))).toBe(!consumed);
      expect((await f.scope.inspect(await f.target(code))).record?.state).toBe("active");
      expect(await f.codes.tokenInventory()).toEqual([]);
    }
  } finally {
    await f.close();
  }
});

test("Custom SSO rejects malformed PKCE and reauthentication parameters before redirecting", async () => {
  const f = await fixture(redisHarness());
  try {
    const invalid: Record<string, string>[] = [
      { code_challenge: pkceChallenge },
      { code_challenge_method: "S256" },
      { code_challenge: pkceChallenge, code_challenge_method: "plain" },
      { code_challenge: "short", code_challenge_method: "S256" },
      { code_challenge: "x".repeat(44), code_challenge_method: "S256" },
      { code_challenge: `${"x".repeat(42)}~`, code_challenge_method: "S256" },
      { prompt: "" },
      { prompt: "none login" },
      { prompt: "consent" },
      ...["", "1e2", "-1", "01", "9007199254740992"].map((max_age) => ({ max_age })),
    ];
    for (const parameters of invalid) {
      const query = new URLSearchParams({ client: "iam", redirectUrl: "https://app.example/callback", ...parameters });
      const response = await f.app.request(`/sso/authorize?${query}`);
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.getSetCookie()).toEqual([]);
    }
  } finally {
    await f.close();
  }
});

const reauthenticationParameters: Record<string, string>[] = [{ prompt: "login" }, { max_age: "0" }, { max_age: "1" }];
test.each(reauthenticationParameters)("Custom SSO reauthenticates the observed root for %p", async (parameters) => {
  const f = await businessFixture(redisHarness());
  try {
    const query = new URLSearchParams({ client: "app", redirectUrl: "https://app.example/callback", ...parameters });
    if (parameters.max_age === "1") await Bun.sleep(1050);
    const started = await f.request(`/sso/authorize?${query}`, {
      headers: { Cookie: `global_session=${f.root}` },
    });
    expect(started.status).toBe(302);
    const login = new URL(started.headers.get("Location") ?? "", "https://iam.example");
    expect(login.pathname).toBe("/portal/login");
    const [cookie] = started.headers.getSetCookie();
    const browserBinding = /^custom_sso_continuation=([^;]+)/u.exec(cookie ?? "")?.[1];
    const continuation = login.searchParams.get("ssoReturn");
    if (!browserBinding || !continuation) throw new Error("Test continuation unavailable");
    expect(started.headers.getSetCookie()).toHaveLength(1);
    const headers = { Cookie: `global_session=${f.root}; custom_sso_continuation=${browserBinding}` };
    const guard = await f.request(`/sso/login-guard${login.search}`, { headers });
    expect(guard.status).toBe(200);
    expect((await guard.json()).data).toMatchObject({ decision: "login", reauth: true });
    expect(guard.headers.getSetCookie()).toEqual([]);

    const inspected = await f.operations.run((operation) =>
      f.customSso.forOperation(operation).inspectLoginContinuation({
        continuation,
        browserBinding,
        globalSessionToken: f.root,
      }),
    );
    expect(inspected).toMatchObject({ root: null, existingSessionToken: f.root });

    const resume = () => f.request(`/sso/resume${login.search}`, { headers });
    const refused = await resume();
    expect(refused.status).toBe(400);
    expect(refused.headers.getSetCookie()).toEqual([]);

    const refreshed = await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("Test session unavailable");
      return await sessions.reauthenticateObservedUserSession(root.value, ["sms"]);
    });
    expect(refreshed.status).toBe("reauthenticated");
    const refreshedGuard = await f.request(`/sso/login-guard${login.search}`, { headers });
    expect((await refreshedGuard.json()).data).toEqual({ decision: "continue", clientCode: "app", clientName: "IAM" });
    const resumed = await resume();
    expect(resumed.status).toBe(302);
    const callback = new URL(resumed.headers.get("Location") ?? "");
    expect(callback.origin + callback.pathname).toBe("https://app.example/callback");
    expect((await f.exchange(callback.searchParams.get("code") ?? "")).status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["https://internal.example", "https://public.example"])(
  "Custom login stays on entry %s and returns to its registered callback",
  async (origin) => {
    const f = await fixture(redisHarness());
    try {
      f.setClient({
        ...f.getClient(),
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          callbackEndpoints: ["https://app.example/sso/callback"],
          validRedirectUrls: ["https://app.example/callback"],
          subjectClaims: [SubjectClaim.SubjectIdentifier],
        },
      });
      const response = await f.app.request(
        `${origin}/sso/authorize?client=iam&redirectUrl=https://app.example/callback`,
      );
      expect(response.status).toBe(302);
      const location = response.headers.get("Location")!;
      expect(location).toStartWith("/portal/login?");
      const login = new URL(location, origin);
      expect(login.origin).toBe(origin);
      const binding = /custom_sso_continuation=([^;]+)/u.exec(response.headers.get("set-cookie")!)![1];
      const token = await f.login();
      const resumed = await f.app.request(`${origin}/sso/resume?${login.searchParams}`, {
        headers: { Cookie: `global_session=${token}; custom_sso_continuation=${binding}` },
      });
      expect(resumed.status).toBe(302);
      const callback = new URL(resumed.headers.get("Location")!);
      expect(callback.origin + callback.pathname).toBe("https://app.example/sso/callback");
      expect(callback.searchParams.get("redirectUrl")).toBe("https://app.example/callback");
    } finally {
      await f.scope.close();
    }
  },
);

test("Custom candidate accepts browser-bound continuation, preserves original callback and redirect after edits", async () => {
  const f = await fixture(redisHarness());
  try {
    const query = new URLSearchParams({
      client: "iam",
      redirectUrl: "https://app.example/callback",
      state: "opaque-state",
      code_challenge: pkceChallenge,
      code_challenge_method: "S256",
      max_age: String(Number.MAX_SAFE_INTEGER),
    });
    const start = await f.app.request(`/sso/authorize?${query}`);
    expect(start.status).toBe(302);
    expect(start.headers.get("location")).toStartWith("/portal/login?");
    const login = new URL(start.headers.get("location")!, "https://internal.example");
    const binding = /custom_sso_continuation=([^;]+)/u.exec(start.headers.get("set-cookie")!)![1];
    expect([...login.searchParams.keys()]).toEqual(["ssoReturn"]);
    expect(login.searchParams.get("ssoReturn")).toHaveLength(43);
    f.setClient({
      ...f.getClient(),
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackEndpoints: ["https://app.example/callback"],
        validRedirectUrls: ["https://other.example/home"],
        subjectClaims: [SubjectClaim.SubjectIdentifier],
      },
    });
    const token = await f.login();
    const headers = { Cookie: `global_session=${token}; custom_sso_continuation=${binding}` };
    const guard = await f.app.request(`/sso/login-guard?${login.searchParams}`, { headers });
    expect(guard.status).toBe(200);
    const guardBody = await guard.json();
    expect(guardBody.data).toEqual({ decision: "continue", clientCode: "iam", clientName: "IAM" });
    const resume = `/sso/resume${login.search}`;
    const wrongBrowser = await f.app.request(resume, {
      headers: { Cookie: `global_session=${token}` },
    });
    expect(wrongBrowser.status).toBe(400);
    const fresh = await f.app.request(`/sso/authorize?${query}`, { headers });
    expect(fresh.status).toBe(400);
    const edited = f.getClient();
    f.setClient({ ...edited, status: ClientStatus.Maintenance });
    const paused = await f.app.request(resume, { headers });
    expect(paused.status).toBe(503);
    expect(paused.headers.get("retry-after")).toBe("3");
    expect(paused.headers.getSetCookie()).toEqual([]);
    f.setClient({
      ...edited,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Public,
        redirectUris: ["https://app.example/callback"],
        postLogoutRedirectUris: [],
        allowedScopes: [OidcScope.OpenId],
      },
    });
    const switched = await f.app.request(resume, { headers });
    expect(switched.status).toBe(400);
    f.setClient(edited);
    f.state.clientReads = 0;
    f.state.permissionReads = 0;
    const resumed = await f.app.request(`${resume}&state=changed&redirectUrl=https://other.example/home`, { headers });
    expect(resumed.status).toBe(302);
    expect(f.state.clientReads).toBe(1);
    expect(f.state.permissionReads).toBe(1);
    const callback = new URL(resumed.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe("https://app.example/callback");
    expect(callback.searchParams.get("state")).toBe("opaque-state");
    const code = callback.searchParams.get("code")!;
    expect(code.split(".")).toHaveLength(3);
    const record = await f.codes.inspectCode("iam", code);
    expect(record).toMatchObject({
      callbackEndpoint: "https://app.example/callback",
      redirectUrl: "https://app.example/callback",
      state: "opaque-state",
      codeChallenge: pkceChallenge,
      codeChallengeMethod: "S256",
      maxAge: Number.MAX_SAFE_INTEGER,
    });
    const replay = await f.app.request(resume, { headers });
    expect(replay.status).toBe(400);
    await f.operations.run(async (operation) => {
      const relation = await f.kernel.forOperation(operation).resolveClientSessionForUse({
        clientId: "iam",
        userSessionId: record!.userSessionId,
        clientSessionId: record!.clientSessionId,
      });
      expect(relation.status).toBe("resolved");
    });
    const exchanged = await f.app.request("/sso/token", {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from("iam:business-secret").toString("base64")}`,
        "X-Forwarded-For": "192.0.2.10",
      },
      body: new URLSearchParams({
        code,
        redirect_uri: "https://app.example/callback",
        code_verifier: pkceVerifier,
      }),
    });
    expect(exchanged.status).toBe(200);
    expect((await exchanged.json()).data).toMatchObject({ state: "opaque-state" });
  } finally {
    await f.scope.close();
  }
});

test("Custom SSO preserves the continuation during admission failure and issues only one Code on concurrent resume", async () => {
  const bothEvaluating = Promise.withResolvers<void>();
  const finishAdmission = Promise.withResolvers<void>();
  let admissionUnavailable = true;
  let evaluating = 0;
  const f = await fixture(redisHarness(), {
    admission: {
      async evaluate() {
        if (admissionUnavailable) return "unavailable";
        if (++evaluating === 2) bothEvaluating.resolve();
        await finishAdmission.promise;
        return "match";
      },
    },
  });
  try {
    f.setClient({ ...f.getClient(), admissionEnabled: true, admissionFilter: {} });
    const start = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback");
    const location = start.headers.get("location");
    const binding = start.headers.getSetCookie().find((cookie) => cookie.startsWith("custom_sso_continuation="));
    if (!location || !binding) throw new Error("Missing Custom SSO login redirect");
    const login = new URL(location, "https://iam.example");
    const root = await f.login();
    const resume = () =>
      f.app.request(`/sso/resume${login.search}`, {
        headers: { Cookie: `${binding.split(";")[0]}; global_session=${root}` },
      });
    const failed = await resume();
    expect(failed.status).toBe(503);
    expect(failed.headers.get("retry-after")).toBe("3");
    expect(failed.headers.get("location")).toBeNull();
    expect(await f.scope.countRecords()).toBe(1);

    admissionUnavailable = false;
    const requests = [resume(), resume()];
    try {
      await Promise.race([
        bothEvaluating.promise,
        Promise.race(requests).then(() => {
          throw new Error("Both resumes did not reach admission");
        }),
      ]);
    } finally {
      finishAdmission.resolve();
    }
    const outcomes = await Promise.all(requests);
    expect(outcomes.map((response) => response.status).sort()).toEqual([302, 400]);
    const callback = outcomes.find((response) => response.status === 302)?.headers.get("location");
    if (!callback) throw new Error("Missing Custom SSO callback");
    const code = new URL(callback).searchParams.get("code");
    if (!code) throw new Error("Missing Custom SSO Code");
    expect(await f.codes.inspectCode("iam", code)).not.toBeNull();
    expect((await f.codes.independentInventory()).matching).toBe(1);
  } finally {
    await f.close();
  }
});

test("Custom state failure and wrong continuation keep the browser root and never deliver a Code", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const headers = { Cookie: `global_session=${token}` };
    const query = new URLSearchParams({ client: "iam", redirectUrl: "https://app.example/callback" });
    for (const after of [false, true]) {
      f.codes.failNext(after);
      const failed = await f.app.request(`/sso/authorize?${query}`, { headers });
      expect(failed.status).toBe(503);
      expect(failed.headers.get("location")).toBeNull();
      expect(failed.headers.get("set-cookie")).toBeNull();
    }
    const invalid = await f.app.request(`/sso/login-guard?${query}&ssoReturn=${"x".repeat(43)}`, { headers });
    expect(invalid.status).toBe(400);
    expect(invalid.headers.get("set-cookie")).toBeNull();
    const info = await f.app.request("/sso/user-info", { headers: { ...headers, Client: "iam" } });
    expect(info.status).toBe(200);
  } finally {
    await f.scope.close();
  }
});

test("candidate root UserInfo keeps Client delivery, published facts and one permission through in-flight completion", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const headers = { Client: "iam", Cookie: `global_session=${token}` };
    f.state.permissionReads = 0;
    f.duringFacts(async () => {
      f.state.permission = "disabled";
    });
    const first = await f.app.request("/sso/user-info", { headers });
    expect(first.status).toBe(200);
    expect(f.state.permissionReads).toBe(1);
    expect(f.state.factsReads).toBe(1);
    const denied = await f.app.request("/sso/user-info", { headers });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("set-cookie")).toContain("Max-Age=0");
    f.state.permission = "enabled";
    f.state.generation++;
    const old = await f.app.request("/sso/user-info", { headers });
    expect(old.status).toBe(401);
    const fresh = await f.login();
    f.setClient({ ...f.getClient(), ssoEnabled: false });
    const disabledClient = await f.app.request("/sso/user-info", {
      headers: { Client: "iam", Cookie: `global_session=${fresh}` },
    });
    expect(disabledClient.status).toBe(401);
    expect(disabledClient.headers.get("set-cookie")).toBeNull();
  } finally {
    await f.scope.close();
  }
});

test("unified login guard preserves temporary Cookie state and logout terminates the observed root", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const start = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback");
    const login = new URL(start.headers.get("location")!, "https://iam.example");
    const browser = start.headers
      .getSetCookie()
      .find((value) => value.startsWith("custom_sso_continuation="))
      ?.split(";")[0];
    if (!browser) throw new Error("Missing Custom SSO continuation Cookie");
    const path = `/sso/login-guard${login.search}`;
    const headers = { Cookie: `${browser}; global_session=${token}` };
    const absent = await f.app.request(path, { headers: { Cookie: browser } });
    const absentBody = await absent.json();
    expect(absent.status).toBe(200);
    expect(absentBody).toMatchObject({ data: { decision: "login" } });
    expect(absent.headers.getSetCookie()).toEqual([]);
    const reuse = await f.app.request(path, { headers });
    const reuseBody = await reuse.json();
    expect(reuse.status).toBe(200);
    expect(reuseBody).toMatchObject({ data: { decision: "continue" } });
    f.state.permission = "unknown";
    const unknown = await f.app.request(path, { headers });
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
    f.state.permission = "enabled";
    f.scope.failNext("resolveUser");
    const storageUnknown = await f.app.request(path, { headers });
    expect(storageUnknown.status).toBe(503);
    expect(storageUnknown.headers.get("set-cookie")).toBeNull();
    const before = f.state.permissionReads;
    const invalid = await f.app.request("/sso/login-guard?client=iam&redirectUrl=https%3A%2F%2Fevil.example", {
      headers,
    });
    expect(invalid.status).toBe(422);
    expect(f.state.permissionReads).toBe(before);
    const logout = await f.app.request("/sso/logout?redirectUrl=https%3A%2F%2Fiam.example", { headers });
    expect(logout.status).toBe(302);
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
    f.state.permission = "enabled";
    const after = await f.app.request(path, { headers });
    const afterBody = await after.json();
    expect(afterBody).toMatchObject({ data: { decision: "login" } });
    expect(after.headers.getSetCookie()).toEqual([expect.stringMatching(/global_session=;.*Max-Age=0/u)]);
  } finally {
    await f.scope.close();
  }
});

test("candidate sub-only delivery avoids Facts, never falls back from a cookie, and logout works with a missing child index", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const client = f.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom configuration");
    f.setClient({
      ...client,
      ssoConfig: { ...client.ssoConfig, subjectClaims: [SubjectClaim.SubjectIdentifier] },
    });
    f.duringFacts(async () => {
      throw new Error("Facts must not be read for sub-only");
    });
    const info = await f.app.request("/sso/user-info", {
      headers: { Client: "iam", Cookie: `global_session=${token}` },
    });
    expect(info.status).toBe(200);
    expect(f.state.factsReads).toBe(0);
    const invalidCookie = await f.app.request("/sso/user-info", {
      headers: { Client: "iam", Cookie: "global_session=invalid", Authorization: token },
    });
    expect(invalidCookie.status).toBe(401);
    const {
      clients: { legacy: legacyRedis },
      close: closeLegacy,
    } = await redisHarness().openScope("custom-sso-legacy", ["legacy"]);
    const legacyToken = `iam_ps_legacy_${randomUUID()}`;
    const legacyKey = `global_session:${legacyToken}`;
    try {
      await legacyRedis.set(legacyKey, JSON.stringify({ subjectIdentifier: f.subjectIdentifier }), "EX", 60);
      const legacy = await f.app.request("/sso/user-info", {
        headers: { Client: "iam", Authorization: legacyToken },
      });
      expect(legacy.status).toBe(401);
      const legacyExists = await legacyRedis.exists(legacyKey);
      expect(legacyExists).toBe(1);
    } finally {
      await closeLegacy();
    }
    const child = await f.operations.run(async (operation) => {
      const root = await f.kernel.forOperation(operation).resolveUserSession(token);
      if (root.status !== "resolved") throw new Error("Missing root");
      const child = await f.kernel
        .forOperation(operation)
        .openClientSession(root.value, { clientId: "application", protocol: "oidc" });
      if (child.status !== "created" && child.status !== "reused") throw new Error("Missing child");
      return child.value.clientSession;
    });
    await f.scope.forgetChildIndex(child.userSessionId);
    const logout = await f.app.request("/sso/logout?redirectUrl=https%3A%2F%2Fiam.example", {
      headers: { Cookie: `global_session=${token}` },
    });
    expect(logout.status).toBe(302);
    const access = await f.operations.run(
      async (operation) =>
        await f.kernel.forOperation(operation).resolveClientSessionForUse({
          userSessionId: child.userSessionId,
          clientSessionId: child.clientSessionId,
          clientId: child.clientId,
        }),
    );
    expect(access.status).toBe("terminated");
  } finally {
    await f.scope.close();
  }
});

test("invalid Custom SSO Token shapes fail authentication and remain discoverable for clearing", async () => {
  const f = await businessFixture(redisHarness());
  try {
    for (const patch of [
      { tokenId: null },
      { clientCode: "" },
      { unexpected: { sessionId: "external-session" } },
      { purpose: "external" },
    ]) {
      const exchange = await f.exchange(await f.authorize());
      expect(exchange.status).toBe(200);
      const {
        data: { sid: token },
      } = await exchange.json();
      await f.codes.replaceToken(token, patch);
      const response = await f.request("/sso/user-info", {
        headers: { Authorization: token, Client: "app" },
      });
      expect(response.status).toBe(503);
    }
    expect(await f.codes.maintenance.inventory({ limit: 1000 })).toMatchObject({ matching: 8, unknown: 0 });
    expect(await f.codes.maintenance.apply({ limit: 1000 })).toMatchObject({ matching: 8, removed: 8, unknown: 0 });
    expect(await f.codes.independentInventory()).toMatchObject({ matching: 0 });
  } finally {
    await f.close();
  }
});

test.each(["managed", "business"])(
  "a v1 %s Token still authenticates and logs out after callback changes",
  async (purpose) => {
    const f = await businessFixture(redisHarness());
    try {
      const response = await f.exchange(await f.authorize());
      expect(response.status).toBe(200);
      const {
        data: { sid },
      } = await response.json();
      await f.codes.replaceToken(sid, { version: 1, purpose });
      const config = f.getClient().ssoConfig;
      if (config?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom SSO configuration");
      f.setClient({ ...f.getClient(), ssoConfig: { ...config, callbackEndpoints: ["https://new.example/callback"] } });

      expect((await f.use(sid)).status).toBe(200);
      expect((await f.use(sid, "app", true)).status).toBe(200);
      expect((await f.request(`/sso/logout?${new URLSearchParams({ token: sid })}`)).status).toBe(302);
      expect((await f.use(sid)).status).toBe(401);
    } finally {
      await f.close();
    }
  },
);

async function warmCustomSsoFixture() {
  const warm = await createWarmSubjectFixture(redisHarness(), {
    userId: 1001,
    profile: { username: "138550", name: "已发布资料", phone: null },
  });
  const businessClientCode = `warm-${randomUUID()}`;
  const sourceReads = { client: 0, credential: 0 };
  const redirectUrl = "https://app.example/callback";
  const scope = await redisHarness().openScope("custom-sso-warm", ["snapshots"]);
  const snapshots = createClientSnapshots({
    redis: scope.clients.snapshots,
    source: {
      async loadClient(clientCode) {
        sourceReads.client++;
        if (clientCode !== businessClientCode) throw new Error("Unexpected warm-cache Client");
        return {
          clientCode,
          clientName: "Warm application",
          status: ClientStatus.Enable,
          ssoEnabled: true,
          admissionEnabled: false,
          admissionFilter: null,
          ssoConfig: {
            protocol: ClientSsoProtocol.CustomSso,
            validRedirectUrls: [redirectUrl],
            subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName, SubjectClaim.ProfileUsername],
            callbackEndpoints: [redirectUrl],
          },
        };
      },
      async loadCredential(clientCode) {
        sourceReads.credential++;
        if (clientCode !== businessClientCode) throw new Error("Unexpected warm-cache SSO Client Secret");
        return { secret: "business-secret", credentialId: randomUUID(), updatedAt: new Date().toISOString() };
      },
    },
  });
  const f = await businessFixture(redisHarness(), {
    ...warm.subject,
    businessClientCode,
    clients: snapshots.client,
    credentials: createClientSecretAuthenticator(snapshots.credential),
  });
  return { ...f, observations: warm.observations, sourceReads };
}

test("Gateway authorization dynamically trims published facts and preserves temporary Cookies; root, instance and account remain authoritative", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const delivered = await f.exchange(code);
    expect(delivered.status).toBe(200);
    const {
      data: { sid: token },
    } = await delivered.json();
    const cookie = `${customSsoLocalSessionCookieName("app")}=${token}`;
    const config = f.getClient().ssoConfig;
    if (config?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom SSO configuration");
    const useCookie = () =>
      f.request("/sso/authz", { headers: { Client: "app", "X-Forwarded-Uri": "/home", Cookie: cookie } });
    const full = await useCookie();
    expect(JSON.parse(Buffer.from(full.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
      name: "已发布资料",
    });
    f.setClient({
      ...f.getClient(),
      ssoConfig: { ...config, subjectClaims: [SubjectClaim.SubjectIdentifier] },
    });
    const reads = f.state.factsReads;
    const minimal = await useCookie();
    expect(JSON.parse(Buffer.from(minimal.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
    });
    expect(f.state.factsReads).toBe(reads);
    f.setClient({ ...f.getClient(), ssoConfig: config });
    f.duringFacts(async () => {
      throw new SubjectAccessUnavailableError();
    });
    const factsFailure = await useCookie();
    expect(factsFailure.status).toBe(503);
    expect(factsFailure.headers.get("set-cookie")).toBeNull();
    f.duringFacts(async () => {});
    f.state.clientUnavailable = true;
    const snapshotFailure = await useCookie();
    expect(snapshotFailure.status).toBe(503);
    expect(snapshotFailure.headers.get("set-cookie")).toBeNull();
    f.state.clientUnavailable = false;
    f.setClient({ ...f.getClient(), ssoEnabled: false });
    const paused = await useCookie();
    expect(paused.status).toBe(400);
    f.setClient({ ...f.getClient(), ssoEnabled: true });
    const restored = await useCookie();
    expect(restored.status).toBe(200);
    f.state.permission = "unknown";
    const unknown = await useCookie();
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
    f.state.permission = "enabled";
    f.state.generation++;
    const stale = await useCookie();
    expect(stale.status).toBe(401);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
    const freshRoot = await f.login();
    const freshCode = await f.authorize("app", freshRoot);
    const freshDelivery = await f.exchange(freshCode);
    expect(freshDelivery.status).toBe(200);
    const {
      data: { sid: freshToken },
    } = await freshDelivery.json();
    await f.scope.forgetChildIndex(freshCode.split(".")[1]!);
    await f.operations.run((operation) => f.roots.forOperation(operation).logout(freshRoot));
    const afterRoot = await f.use(freshToken, "app", true);
    expect(afterRoot.status).toBe(401);
    const old = await f.use(token, "app", true);
    expect(old.status).toBe(401);
  } finally {
    await f.close();
  }
});

test.each(["", "#/djDesk/orgStruct?tab=1"])(
  "business exchange consumes its Code and delivers the fixed-purpose bearer with fragment %s",
  async (fragment) => {
    const f = await businessFixture(redisHarness());
    try {
      const redirectUrl = `https://app.example/callback${fragment}`;
      const code = await f.authorize(undefined, undefined, redirectUrl);
      const response = await f.exchange(code, undefined, undefined, redirectUrl);
      expect(response.status).toBe(200);
      const { data } = await response.json();
      expect(data.sid).toMatch(/^cs_/u);
      expect(data.sid).not.toBe(code.split(".")[2]);
      expect(data.ttl).toBeGreaterThan(0);
      const before = await f.codes.inspectToken(data.sid);
      expect(before?.record.version).toBe(2);
      expect(await f.codes.inspectCode("app", code)).toBeNull();
      const info = await f.use(data.sid);
      expect(info.status).toBe(200);
      expect((await info.json()).data.profile.name).toBe("已发布资料");
    } finally {
      await f.close();
    }
  },
);

test("SSO disablement pauses Token use and re-enablement restores the same Token", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data).not.toHaveProperty("state");
    const initial = f.getClient();
    f.setClient({ ...initial, ssoEnabled: false });
    const paused = await f.use(data.sid);
    expect(paused.status).toBe(400);
    f.setClient(initial);
    const resumed = await f.use(data.sid);
    expect(resumed.status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["disabled", "unknown"])("Client Maintenance takes precedence over %s Subject Access", async (permission) => {
  const f = await businessFixture(redisHarness());
  try {
    const issued = await f.exchange(await f.authorize());
    expect(issued.status).toBe(200);
    const { data } = await issued.json();
    const cookie = `${customSsoLocalSessionCookieName("app")}=${data.sid}`;
    const authorize = () =>
      f.request("/sso/authz", { headers: { Client: "app", "X-Forwarded-Uri": "/home", Cookie: cookie } });
    const initial = f.getClient();
    f.setClient({ ...initial, status: ClientStatus.Maintenance });
    f.state.permission = permission;
    const response = await authorize();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.Maintenance });
    expect(response.headers.getSetCookie()).toEqual([]);

    f.setClient(initial);
    f.state.permission = "enabled";
    expect((await authorize()).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("silent authorization distinguishes session loss from storage failure and corruption", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const target = await f.target(await f.authorize());
    const redirectUrl = "https://app.example/callback";
    const query = new URLSearchParams({ client: "app", redirectUrl, prompt: "none", state: "opaque" });
    const authorize = () => f.request(`/sso/authorize?${query}`, { headers: { Cookie: `global_session=${f.root}` } });
    f.scope.failNext("open");
    const outage = await authorize();
    expect(outage.status).toBe(503);
    expect(outage.headers.get("Retry-After")).toBe("3");
    expect(outage.headers.getSetCookie()).toEqual([]);

    const restore = await f.scope.corruptRecord(target);
    const corrupted = await authorize();
    expect(corrupted.status).toBe(503);
    expect(corrupted.headers.get("Retry-After")).toBe("3");
    expect(corrupted.headers.getSetCookie()).toEqual([]);
    await restore();

    const shortRoot = await f.operations.run(async (operation) => {
      const existing = await f.kernel.forOperation(operation).resolveUserSession(f.root);
      if (existing.status !== "resolved") throw new Error("Fixture root missing");
      const shortKernel = f.scope.createFactory({ userSessionTtlSeconds: 1 });
      const op = f.scope.createOperation();
      try {
        const created = await shortKernel.forOperation(op.operation).createUserSession({
          subjectIdentifier: existing.value.userSession.subjectIdentifier,
          subjectContext: existing.value.userSession.subjectContext,
          amr: ["pwd"],
        });
        return created.bearer;
      } finally {
        op.close();
      }
    });
    f.scope.afterNext("resolveUser", async () => {
      await Bun.sleep(1100);
    });
    const response = await f.request(`/sso/authorize?${query}`, { headers: { Cookie: `global_session=${shortRoot}` } });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe(`${redirectUrl}?error=login_required&state=opaque`);
    expect(response.headers.getSetCookie()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("application UserInfo reads Facts for attributes while sub-only Gateway authorization skips Facts", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const initial = f.getClient();
    const minimal = {
      protocol: ClientSsoProtocol.CustomSso,
      callbackEndpoints: ["https://app.example/callback"],
      validRedirectUrls: ["https://app.example/callback"],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
    } as const;
    f.setClient({
      ...initial,
      ssoConfig: {
        ...minimal,
        callbackEndpoints: [...minimal.callbackEndpoints],
        validRedirectUrls: [...minimal.validRedirectUrls],
        subjectClaims: [...minimal.subjectClaims],
      },
    });
    const reads = f.state.factsReads;
    const minimalResponse = await f.use(data.sid);
    expect((await minimalResponse.json()).data).toEqual({
      version: 5,
      subjectIdentifier: f.subjectIdentifier,
    });
    expect(f.state.factsReads).toBe(reads + 1);
    const authz = await f.use(data.sid, "app", true);
    expect(JSON.parse(Buffer.from(authz.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
    });
    expect(f.state.factsReads).toBe(reads + 1);
  } finally {
    await f.close();
  }
});

test("a wrong Client cannot use a business Token or invalidate its rightful use", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const wrong = await f.use(data.sid, "other");
    expect(wrong.status).toBe(401);
    expect((await f.use(data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("five client authentication failures block by Client Code and IP before Code consumption", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const original = await f.codes.inspectCode("app", code);
    const before = await f.scope.inspect(target);
    expect(original).not.toBeNull();
    const ip = "192.0.2.10";
    const exchange = (forwardedFor: string, secret?: string) =>
      f.exchange(code, secret, undefined, undefined, undefined, forwardedFor);
    for (let attempt = 0; attempt < 5; attempt++) {
      const failed = await exchange(ip, "wrong");
      expectClientAuthFailure(failed);
      expect(await failed.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
    }

    const blocked = await exchange(`${ip}, 198.51.100.4`);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expectExchangeNotAttempted(blocked);
    expect(await f.codes.inspectCode("app", code)).toEqual(original);
    expect(await f.scope.inspect(target)).toEqual(before);

    const other = await f.authorize("other");
    expect((await f.exchange(other, undefined, undefined, undefined, "other", ip)).status).toBe(200);
    expect((await exchange("192.0.2.11")).status).toBe(200);
    expect((await exchange(ip)).status).toBe(429);
  } finally {
    await f.close();
  }
});

test("untrusted forwarded IPs cannot bypass the real peer's client authentication limit", async () => {
  const f = await businessFixture(redisHarness(), { trustProxy: false, listen: true });
  try {
    const code = await f.authorize();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const failed = await f.exchange(code, "wrong", undefined, undefined, undefined, `192.0.2.${attempt}`);
      expectClientAuthFailure(failed);
    }
    const blocked = await f.exchange(code, undefined, undefined, undefined, undefined, "192.0.2.10");
    expect(blocked.status).toBe(429);
    expectExchangeNotAttempted(blocked);
    expect(await f.codes.inspectCode("app", code)).not.toBeNull();
  } finally {
    await f.close();
  }
});

test("successful HTTP exchange clears prior client authentication failures in Redis", async () => {
  const f = await businessFixture(redisHarness());
  try {
    for (let round = 0; round < 2; round++) {
      const code = await f.authorize();
      for (let attempt = 0; attempt < 4; attempt++) {
        expectClientAuthFailure(await f.exchange(code, "wrong"));
      }
      expect((await f.exchange(code)).status).toBe(200);
    }
  } finally {
    await f.close();
  }
});

test("unavailable limiter Redis returns retryable 503 before touching Code or ClientSession", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const original = await f.codes.inspectCode("app", code);
    const before = await f.scope.inspect(target);
    f.codes.failAction("clientAuthCheck");

    const failed = await f.exchange(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Retry-After")).toBe("3");
    expect(await failed.json()).toMatchObject({ code: CommonErrorCode.InternalError, data: null });
    expectExchangeNotAttempted(failed);
    expect(await f.codes.inspectCode("app", code)).toEqual(original);
    expect(await f.scope.inspect(target)).toEqual(before);
  } finally {
    await f.close();
  }
});

test("limiter Redis failure during successful delivery compensates the prepared Token", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    f.codes.failAction("clientAuthClear");

    const failed = await f.exchange(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Retry-After")).toBe("3");
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(failed.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
    expect(failed.headers.get("X-IAM-Token-Compensation")).toBe("removed");
    expect(await f.codes.inspectCode("app", code)).toBeNull();
    expect(await f.codes.tokenInventory()).toEqual([]);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test.each([
  { fault: "save-before", status: 503, compensation: "missing" },
  { fault: "save-after", status: 503, compensation: "removed" },
  { fault: "tombstone", status: 503, compensation: "removed" },
])("business exchange compensates a Token after $fault", async ({ fault, status, compensation }) => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    if (fault.startsWith("save-")) f.codes.failAction("saveToken", fault === "save-after");
    if (fault === "tombstone") f.codes.failAction("saveTombstone");
    const response = await f.exchange(code);
    expect(response.status).toBe(status);
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
    expect(response.headers.get("X-IAM-Token-Compensation")).toBe(compensation);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
    expect(await f.codes.inspectCode("app", code)).toBeNull();
    expect(await f.codes.tokenInventory()).toEqual([]);
  } finally {
    await f.close();
  }
});

test("best-effort independent login audit failure still delivers the issued Token", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    f.state.businessAuditFails = true;
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect((await f.use(data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("business authentication and location rejection leave Code and exact relationship untouched", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const original = await f.codes.inspectCode("app", code);
    const [id, userSessionId, clientSessionId] = code.split(".");
    for (const { submitted, secret, client, status } of [
      { submitted: code, secret: "wrong", status: 401 },
      { submitted: code, secret: "unknown", status: 503 },
      { submitted: code, client: "other", status: 400 },
      { submitted: "malformed", status: 400 },
      { submitted: `${id}.${randomUUID()}.${clientSessionId}`, status: 400 },
      { submitted: `${id}.${userSessionId}.${randomUUID()}`, status: 400 },
    ]) {
      const response = await f.exchange(submitted, secret, "", "https://app.example/callback", client);
      expect(response.status).toBe(status);
      expectExchangeNotAttempted(response);
      if (status === 401) expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
      if (status === 503) expect(response.headers.get("Retry-After")).toBe("3");
      expect((await f.scope.inspect(target)).record?.state).toBe("active");
      expect(await f.codes.inspectCode("app", code)).toEqual(original);
    }
  } finally {
    await f.close();
  }
});

test.each([
  { fault: "missing", status: 400, consumption: "missing" },
  { fault: "query", status: 400, consumption: "not_attempted" },
  { fault: "maintenance", status: 503, consumption: "not_attempted" },
  { fault: "redirect-format", status: 400, consumption: "not_attempted" },
  { fault: "redirect-mismatch", status: 400, consumption: "consumed" },
  { fault: "corrupt", status: 503, consumption: "corrupt" },
  { fault: "consume-before", status: 503, consumption: "unknown" },
  { fault: "consume-after", status: 503, consumption: "unknown" },
  { fault: "instance", status: 400, consumption: "consumed" },
  { fault: "payload-expiry", status: 400, consumption: "consumed" },
  { fault: "permission", status: 401, consumption: "consumed" },
  { fault: "projection", status: 500, consumption: "consumed" },
])("business exchange maps $fault and preserves existing relationships", async ({ fault, status, consumption }) => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const other = await f.authorize("other");
    const target = await f.target(code);
    const otherTarget = await f.target(other, "other");
    const original = await f.codes.inspectCode("app", code);
    if (fault === "maintenance") f.setClient({ ...f.getClient(), status: ClientStatus.Maintenance });
    if (fault === "corrupt") await f.codes.corruptCode("app", code);
    if (fault.startsWith("consume-")) f.codes.failAction("consume", fault === "consume-after");
    if (fault === "instance") await f.codes.replaceCode("app", code, { userSessionInstance: randomUUID() });
    if (fault === "payload-expiry") await f.codes.replaceCode("app", code, { expiresAt: Date.now() - 1 });
    if (fault === "permission") f.state.permission = "disabled";
    if (fault === "projection")
      f.duringFacts(async () => {
        throw new Error("projection failed");
      });
    const submitted = fault === "missing" ? `${"x".repeat(43)}.${code.split(".").slice(1).join(".")}` : code;
    const redirect =
      fault === "redirect-format" ? "broken" : fault === "redirect-mismatch" ? "https://other.example" : undefined;
    const response = await f.exchange(
      submitted,
      "business-secret",
      fault === "query" ? "?token=invalid" : "",
      redirect,
    );
    expect(response.status).toBe(status);
    expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe(consumption);
    expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
    if (fault === "permission") {
      expect(await response.json()).toMatchObject({ code: CommonErrorCode.SessionInvalid });
      expect(f.warnings).toContainEqual({
        event: "custom_sso_exchange_failed",
        requestId: expect.any(String),
        traceId: null,
        consumption: "consumed",
        failure: SUBJECT_ACCESS_DISABLED,
        effect: { kind: "none" },
      });
    }
    const preserved = consumption === "not_attempted" || fault === "missing" || fault === "consume-before";
    expect(await f.codes.inspectCode("app", code)).toEqual(preserved ? original : null);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
    expect((await f.scope.inspect(otherTarget)).record?.state).toBe("active");
    expect(await f.codes.tokenInventory()).toEqual([]);
  } finally {
    await f.close();
  }
});

test.each(["disabled", "wrong-protocol"] as const)(
  "post-authentication %s never consumes a Code or uses up the credential rate limit",
  async (fault) => {
    const f = await businessFixture(redisHarness());
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      const client = f.getClient();
      const original = await f.codes.inspectCode("app", code);
      f.setClient(
        fault === "disabled"
          ? { ...client, status: ClientStatus.Disable }
          : {
              ...client,
              ssoConfig: {
                protocol: ClientSsoProtocol.Oidc,
                clientType: OidcClientType.Public,
                redirectUris: ["https://app.example/callback"],
                postLogoutRedirectUris: [],
                allowedScopes: [OidcScope.OpenId],
              },
            },
      );
      for (let attempt = 0; attempt < 6; attempt++) {
        const response = await f.exchange(code);
        expect(response.status).toBe(400);
        expect(response.headers.get("WWW-Authenticate")).toBeNull();
        expectExchangeNotAttempted(response);
      }
      expect(await f.codes.inspectCode("app", code)).toEqual(original);
      expect((await f.scope.inspect(target)).record?.state).toBe("active");
      f.setClient(client);
      expect((await f.exchange(code)).status).toBe(200);
    } finally {
      await f.close();
    }
  },
);

test("Custom SSO Code replay revokes only its Token and preserves the shared ClientSession", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const first = await f.authorize();
    const sibling = await f.authorize();
    const target = await f.target(first);
    expect(await f.target(sibling)).toEqual(target);
    const { data: firstToken } = await (await f.exchange(first)).json();
    const { data: siblingToken } = await (await f.exchange(sibling)).json();
    expect((await f.use(firstToken.sid)).status).toBe(200);
    f.codes.failAction("revokeToken");
    for (const status of ["unknown", "removed", "missing"]) {
      const replay = await f.exchange(first);
      expect(replay.status).toBe(400);
      expect(replay.headers.get("X-IAM-Code-Consumption")).toBe("missing");
      expect(replay.headers.get("X-IAM-Token-Compensation")).toBe(status);
      expect(replay.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
      expect((await f.use(firstToken.sid)).status).toBe(status === "unknown" ? 200 : 401);
      expect((await f.use(siblingToken.sid)).status).toBe(200);
    }
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("root termination denies Token even with missing child index; other root and later instance survive", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const { data } = await (await f.exchange(code)).json();
    const otherRoot = await f.login();
    const otherCode = await f.authorize("app", otherRoot);
    const other = await (await f.exchange(otherCode)).json();
    await f.scope.forgetChildIndex(code.split(".")[1]!);
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("root missing");
      const result = await sessions.revokeObservedUserSession(root.value);
      expect(result.status).toBe("terminated");
    });
    expect((await f.use(data.sid)).status).toBe(401);
    expect((await f.use(other.data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const after of [false, true]) {
  test(`business revocation ${after ? "unknown committed" : "failed before write"} is distinct from burned Code and failed Token compensation`, async () => {
    const f = await businessFixture(redisHarness());
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      f.codes.afterAction("saveToken", async () => {
        f.scope.failNext("revoke", after);
        f.codes.failAction("removeToken");
      });
      const failure = await captureRejection(
        f.operations.run((operation) =>
          f.customAccess!.forOperation(operation).exchange(
            {
              clientCode: "app",
              clientSecret: "business-secret",
              clientIp: "127.0.0.1",
              code,
              redirectUri: "https://app.example/callback",
            },
            () => {
              throw new Error("delivery failed");
            },
          ),
        ),
      );
      expect(failure).toMatchObject({
        consumption: "consumed",
        effect: { kind: "client_session_revoked", revocation: { status: "unknown" } },
      });
      expect(await f.codes.inspectCode("app", code)).toBeNull();
      const inventory = await f.codes.tokenInventory();
      expect(inventory).toHaveLength(1);
      expect((await f.scope.inspect(target)).record?.state).toBe(after ? "terminated" : "active");
      const report = await f.codes.maintenance.apply({ limit: 1000 });
      expect(report.removed).toBe(2);
      expect(report.unknown).toBe(0);
      const verification = await f.codes.independentInventory();
      expect(verification.matching).toBe(0);
    } finally {
      await f.close();
    }
  });
}

test("owner maintenance clears Tokens, a legacy index and malformed Code while preserving sessions", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const token = await (await f.exchange(code)).json();
    const otherCode = await f.authorize("other");
    const other = await (
      await f.exchange(otherCode, "business-secret", "", "https://app.example/callback", "other")
    ).json();
    const malformed = await f.authorize();
    const target = await f.target(malformed);
    const sessionBefore = await f.scope.inspect(target);
    await f.codes.corruptCode("app", malformed);
    await f.codes.removeTokenTtl(token.data.sid);
    await f.codes.seedLegacyTokenIndex(other.data.sid);
    const report = await f.codes.maintenance.apply({ limit: 1000 });
    expect(report).toMatchObject({ matching: 6, removed: 6, unknown: 0 });
    expect((await f.use(token.data.sid)).status).toBe(401);
    expect((await f.use(other.data.sid, "other")).status).toBe(401);
    const verification = await f.codes.independentInventory();
    expect(verification.matching).toBe(0);
    const sessionAfter = await f.scope.inspect(target);
    expect(sessionAfter).toEqual(sessionBefore);
  } finally {
    await f.close();
  }
});

test("Custom SSO business HTTP flows reuse warm Redis data without source reads", async () => {
  const f = await warmCustomSsoFixture();
  try {
    const warmResult = await f.exchange(await f.authorize());
    expect(warmResult.status).toBe(200);
    await warmResult.text();
    expect(f.sourceReads).toEqual({ client: 1, credential: 1 });
    const before = { ...f.observations };
    f.sourceReads.client = 0;
    f.sourceReads.credential = 0;

    for (let iteration = 0; iteration < 3; iteration++) {
      const exchanged = await f.exchange(await f.authorize());
      expect(exchanged.status).toBe(200);
      const { data } = await exchanged.json();
      const info = await f.use(data.sid);
      expect(info.status).toBe(200);
      await info.text();
      const authorized = await f.use(data.sid, f.businessClientCode, true);
      expect(authorized.status).toBe(200);
      await authorized.text();
    }

    expect(f.sourceReads).toEqual({ client: 0, credential: 0 });
    expect(f.observations.barrierHits).toBeGreaterThan(before.barrierHits);
    expect(f.observations.factsHits).toBeGreaterThan(before.factsHits);
    expect(f.observations).toMatchObject({ barrierMisses: 0, factsSourceReads: 0, factsSql: 0 });
  } finally {
    await f.close();
  }
});

test("a terminated original root rejects a consumed Code without revoking its application session", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const next = await f.authorize();
    const target = await f.target(next);
    await f.scope.forgetChildIndex(target.userSessionId);
    const before = await f.scope.inspect(target);
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.observeUserSessionForRevocation(next.split(".")[1]!);
      if (root.status !== "resolved") throw new Error("root missing");
      await sessions.revokeObservedUserSession(root.value);
    });
    const failed = await f.exchange(next);
    expect(failed.status).toBe(401);
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(failed.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
    expect(await f.codes.inspectCode("app", next)).toBeNull();
    expect(await f.scope.inspect(target)).toEqual(before);
  } finally {
    await f.close();
  }
});

test("failed Token compensation reports a known corrupt ClientSession revocation", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    let restore: (() => Promise<void>) | undefined;
    const failure = await captureRejection(
      f.operations.run((operation) =>
        f.customAccess!.forOperation(operation).exchange(
          {
            clientCode: "app",
            clientSecret: "business-secret",
            clientIp: "127.0.0.1",
            code,
            redirectUri: "https://app.example/callback",
          },
          async () => {
            restore = await f.scope.corruptRecord(target);
            f.codes.failAction("removeToken");
            throw new Error("delivery failed");
          },
        ),
      ),
    );
    expect(failure).toMatchObject({
      consumption: "consumed",
      effect: { kind: "client_session_revoked", revocation: { status: "failed" } },
    });
    expect(await f.codes.tokenInventory()).toHaveLength(1);
    await restore?.();
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("new protocol marker does not invalidate old Token, but protocol selection and account generation independently gate use", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const { data } = await (await f.exchange(code)).json();
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("root missing");
      const opened = await sessions.openClientSession(root.value, { clientId: "app", protocol: "oidc" });
      expect(opened.status).toBe("reused");
    });
    expect((await f.use(data.sid)).status).toBe(200);
    const initial = f.getClient();
    f.setClient({
      ...initial,
      ssoConfig: {
        protocol: ClientSsoProtocol.Oidc,
        clientType: OidcClientType.Public,
        redirectUris: ["https://app.example/callback"],
        postLogoutRedirectUris: [],
        allowedScopes: [OidcScope.OpenId],
      },
    });
    expect((await f.use(data.sid)).status).toBe(400);
    f.setClient(initial);
    expect((await f.use(data.sid)).status).toBe(200);
    f.state.permission = "disabled";
    expect((await f.use(data.sid)).status).toBe(401);
    f.state.permission = "enabled";
    f.state.generation++;
    expect((await f.use(data.sid)).status).toBe(401);
    const newRoot = await f.login();
    const newCode = await f.authorize("app", newRoot);
    const newToken = await (await f.exchange(newCode)).json();
    expect((await f.use(newToken.data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["terminated", "unknown"] as const)(
  "a Custom SSO Token removal timeout falls back to bounded ClientSession revocation (%s)",
  async (status) => {
    const f = await businessFixture(redisHarness(), { failureEffectTimeoutMs: 25 });
    const removal = createDeferredLatch();
    const revocation = createDeferredLatch();
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      f.codes.failAction("clientAuthClear");
      f.codes.beforeAction("removeToken", async () => {
        await removal.wait();
        throw new Error("Token removal rejected after deadline");
      });
      if (status === "unknown") f.scope.afterNext("revoke", revocation.wait);
      const response = await f.exchange(code);
      expect(response.status).toBe(503);
      expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe(status);
      expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe("unknown");
      expect(await f.codes.tokenInventory()).toHaveLength(1);
      expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
      const fresh = await f.authorize();
      const replacement = await f.target(fresh);
      expect(replacement).not.toEqual(target);
      removal.release();
      revocation.release();
      expect((await f.scope.inspect(replacement)).record?.state).toBe("active");
    } finally {
      removal.release();
      revocation.release();
      await f.close();
    }
  },
);

test("malformed and unavailable Token state fails closed without session revocation", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const next = await f.authorize();
    const target = await f.target(next);
    const nextToken = await (await f.exchange(next)).json();
    f.codes.failNext();
    expect((await f.use(nextToken.data.sid)).status).toBe(503);
    await f.codes.corruptToken(nextToken.data.sid);
    expect((await f.use(nextToken.data.sid)).status).toBe(503);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test.each(["future issuance", "expiry equal to issuance"])(
  "Custom SSO rejects token time corruption: %s",
  async (kind) => {
    const f = await businessFixture(redisHarness());
    try {
      const response = await f.exchange(await f.authorize());
      expect(response.status).toBe(200);
      const { data } = await response.json();
      const stored = await f.codes.inspectToken(data.sid);
      if (!stored) throw new Error("Token required");
      const { issuedAt, expiresAt } = stored.record;
      const patch =
        kind === "future issuance"
          ? { issuedAt: expiresAt + 60_000, expiresAt: expiresAt + 120_000 }
          : { expiresAt: issuedAt };
      await f.codes.replaceToken(data.sid, patch);
      const failure = await captureRejection(f.codes.inspectToken(data.sid));
      expect(failure).toBeInstanceOf(CustomSsoStateUnavailableError);
      expect(failure).toMatchObject({ outcome: "corrupt" });
    } finally {
      await f.close();
    }
  },
);

test("maintenance inventory carries SCAN overflow without exceeding the per-page work budget", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const consumed = await f.authorize();
    expect((await f.exchange(consumed)).status).toBe(200);
    await f.authorize();
    await f.authorize();
    let cursor = "0";
    let matching = 0;
    let pages = 0;
    do {
      const page = await f.codes.maintenance.inventory({ cursor, limit: 1 });
      expect(page.matching).toBeLessThanOrEqual(1);
      expect(page.unknown).toBe(0);
      matching += page.matching;
      cursor = page.nextCursor;
      pages++;
      expect(pages).toBeLessThan(30);
    } while (cursor !== "0");
    expect(matching).toBe(4);
  } finally {
    await f.close();
  }
});

test("root Cookie takes precedence over query application Token during logout", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const issued = await f.exchange(await f.authorize());
    const body = await issued.json();
    const currentRoot = await f.login();
    const response = await f.request(`/sso/logout?${new URLSearchParams({ token: body.data.sid })}`, {
      headers: { Cookie: `global_session=${currentRoot}` },
    });
    expect(response.status).toBe(302);
    const original = await f.use(body.data.sid);
    expect(original.status).toBe(200);
    const current = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).resolveUserSession(currentRoot),
    );
    expect(current.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("application Token logout remains available during Client Maintenance and preserves unrelated roots", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const response = await f.exchange(await f.authorize());
    expect(response.status).toBe(200);
    const {
      data: { sid: token },
    } = await response.json();
    const other = await f.login();
    f.setClient({ ...f.getClient(), status: ClientStatus.Maintenance });
    f.state.permission = "disabled";
    const permissionReads = f.state.permissionReads;
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token })}`);
    expect(logout.status).toBe(302);
    expect(f.state.permissionReads).toBe(permissionReads);
    const original = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
    const unrelated = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(other));
    expect(original.status).toBe("terminated");
    expect(unrelated.status).toBe("resolved");
  } finally {
    await f.close();
  }
});

for (const gate of ["disabled", "sso-disabled"] as const) {
  test(`application Token logout preserves old Client rejection semantics (${gate})`, async () => {
    const f = await businessFixture(redisHarness());
    try {
      const response = await f.exchange(await f.authorize());
      const body = await response.json();
      f.setClient({
        ...f.getClient(),
        ...(gate === "disabled" ? { status: ClientStatus.Disable } : { ssoEnabled: false }),
      });
      const logout = await f.request(`/sso/logout?${new URLSearchParams({ token: body.data.sid })}`);
      expect(logout.status).toBe(401);
      const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
      expect(root.status).toBe("resolved");
    } finally {
      await f.close();
    }
  });
}

test("application Token logout uses immutable owner and identity despite a later ClientSession protocol marker", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const response = await f.exchange(await f.authorize());
    const body = await response.json();
    const opened = await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("Expected root");
      return await sessions.openClientSession(root.value, { clientId: "app", protocol: "oidc" });
    });
    expect(opened.status).toBe("reused");
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token: body.data.sid })}`);
    expect(logout.status).toBe(302);
    const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
    expect(root.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("Custom SSO login guard returns the decision and application identity", async () => {
  const f = await fixture(redisHarness());
  try {
    const start = await f.app.request("/sso/authorize?client=iam&redirectUrl=https%3A%2F%2Fapp.example%2Fcallback");
    expect(start.status).toBe(302);
    const loginUrl = new URL(start.headers.get("Location")!, "https://iam.example");
    const cookie = start.headers.getSetCookie().find((value) => value.startsWith("custom_sso_continuation="));
    if (!cookie) throw new Error("Missing Custom SSO continuation Cookie");
    const guard = await f.app.request(`/sso/login-guard${loginUrl.search}`, {
      headers: { Cookie: cookie.split(";")[0]! },
    });
    expect(guard.status).toBe(200);
    const body = await guard.json();
    expect(body.data).toEqual({ decision: "login", clientCode: "iam", clientName: "IAM" });
  } finally {
    await f.close();
  }
});
