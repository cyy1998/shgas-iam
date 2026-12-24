import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createClientSecretAuthenticator, createClientSnapshots } from "@backend/identity/client-snapshot";
import { digest as tokenHash } from "@backend/identity/session-kernel/postgres";
import { SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { protocolTransientStates, userSessions } from "@backend/platform/db/schema/public";
import { testSsoPeppers, testSsoSlot } from "@backend/platform/db/testing/seed";
import { customSsoLocalSessionCookieName, encodeCustomSsoClientCode } from "@backend/platform/http/http";
import { computePkceS256Challenge } from "@backend/platform/runtime/pkce";
import { createTrustedSsoResumeStore } from "@backend/protocols/custom-sso/sso";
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
import { eq } from "drizzle-orm";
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
  expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
}

function expectClientAuthFailure(response: Response) {
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
  expectExchangeNotAttempted(response);
}

test("Custom SSO rejects legacy and malformed codes and revokes the issued token on replay", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const record = await f.codes.inspectCode("app", code);
    if (!record) throw new Error("Expected issued authorization code");
    const legacy = `${record.codeId}.${record.userSessionId}.${record.clientSessionId}`;
    for (const invalid of [legacy, code.slice(0, -1)]) {
      expect(await f.codes.inspectCode("app", invalid)).toBeNull();
      const rejected = await f.exchange(invalid);
      expect(rejected.status).toBe(400);
      expect(rejected.headers.getSetCookie()).toEqual([]);
      expectExchangeNotAttempted(rejected);
      expect(await rejected.json()).toMatchObject({ data: null });
      expect(await f.codes.tokenInventory()).toEqual([]);
    }
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect((await f.use(data.sid)).status).toBe(200);
    expect((await f.exchange(code)).status).toBe(400);
    expect((await f.use(data.sid)).status).toBe(401);
  } finally {
    await f.close();
  }
});

test("a trusted resume handle binds the original client, redirect and state and works once without a cookie", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const store = createTrustedSsoResumeStore(f.scope.db);
    const binding = { client: "app", redirectUrl: "https://app.example/callback", state: "original + &" };
    const resumeHandle = await store.issue({ ...binding, rootToken: f.root });
    expect(resumeHandle).toMatch(/^tr_[A-Za-z0-9_-]{43}$/u);
    const [row] = await f.scope.db.select().from(protocolTransientStates);
    if (!row) throw new Error("Expected a trusted resume record");
    expect(row.kind).toBe("sso_trusted_resume");
    expect(row.handleDigest).toEqual(tokenHash(resumeHandle));
    expect(row.expiresAt.getTime() - row.createdAt.getTime()).toBe(60_000);
    expect(row.payload).toEqual({ version: 1, tokenDigestHex: tokenHash(f.root).toString("hex") });
    const authorize = async (overrides: Record<string, string> = {}, headers?: HeadersInit) => {
      const query = new URLSearchParams({ ...binding, resumeHandle, prompt: "none", ...overrides });
      const response = await f.request(`/sso/authorize?${query}`, { headers });
      expect(response.status).toBe(302);
      return new URL(response.headers.get("Location") ?? "").searchParams;
    };
    const tampered: Record<string, string>[] = [
      { client: "other" },
      { redirectUrl: `${binding.redirectUrl}#other` },
      { state: "changed" },
      { resumeHandle: "bad", token: f.root },
    ];
    for (const override of tampered) {
      const denied = await authorize(override);
      expect(denied.get("error")).toBe("login_required");
      expect(denied.has("code")).toBe(false);
    }
    const callback = await authorize();
    const code = callback.get("code") ?? "";
    expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
    expect(callback.get("state")).toBe(binding.state);
    expect(callback.has("resumeHandle")).toBe(false);
    expect((await f.exchange(code)).status).toBe(200);
    expect((await authorize()).get("error")).toBe("login_required");
    expect(await f.scope.db.select().from(protocolTransientStates)).toEqual([]);

    const freshHandle = await store.issue({ ...binding, rootToken: f.root });
    const otherRoot = await f.login();
    const fresh = await authorize({ resumeHandle: freshHandle }, { Cookie: `global_session=${otherRoot}` });
    expect(await f.codes.codeBinding("app", fresh.get("code") ?? "")).toEqual(await f.codes.codeBinding("app", code));
    expect(await store.consume({ ...binding, handle: freshHandle })).toBeNull();

    const disabledHandle = await store.issue({ ...binding, rootToken: f.root });
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    expect((await authorize({ resumeHandle: disabledHandle })).get("error")).toBe("login_required");

    const omittedStateBinding = { client: "app", redirectUrl: "https://app.example/callback" };
    const omittedStateHandle = await store.issue({ ...omittedStateBinding, rootToken: f.root });
    expect(await store.consume({ ...omittedStateBinding, state: "", handle: omittedStateHandle })).toBeNull();
    expect(await store.consume({ ...omittedStateBinding, handle: omittedStateHandle })).toEqual(tokenHash(f.root));

    const emptyStateBinding = { ...omittedStateBinding, state: "" };
    const emptyStateHandle = await store.issue({ ...emptyStateBinding, rootToken: f.root });
    expect(await store.consume({ ...omittedStateBinding, handle: emptyStateHandle })).toBeNull();
    expect(await store.consume({ ...emptyStateBinding, handle: emptyStateHandle })).toEqual(tokenHash(f.root));
  } finally {
    await f.close();
  }
});

test("authorize ignores a root token in the query and still accepts the Authorization header", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const query = new URLSearchParams({
      client: "app",
      redirectUrl: "https://app.example/callback",
      prompt: "none",
      token: f.root,
    });
    const denied = await f.request(`/sso/authorize?${query}`);
    expect(new URL(denied.headers.get("Location") ?? "").searchParams.get("error")).toBe("login_required");
    query.delete("token");
    const allowed = await f.request(`/sso/authorize?${query}`, { headers: { Authorization: f.root } });
    expect(new URL(allowed.headers.get("Location") ?? "").searchParams.get("code")).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
  } finally {
    await f.close();
  }
});

test("trusted resume normalizes URLs, consumes atomically and rejects expired or malformed records", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const store = createTrustedSsoResumeStore(f.scope.db);
    const issue = () => store.issue({ client: "app", redirectUrl: "https://APP.example:443", rootToken: f.root });
    const consume = (handle: string) => store.consume({ client: "app", redirectUrl: "https://app.example/", handle });
    const handle = await issue();
    const results = await Promise.all([consume(handle), consume(handle)]);
    expect(results).toContainEqual(tokenHash(f.root));
    expect(results).toContain(null);

    const expired = await issue();
    await f.scope.db
      .update(protocolTransientStates)
      .set({ createdAt: new Date(Date.now() - 2000), expiresAt: new Date(Date.now() - 1000) })
      .where(eq(protocolTransientStates.handleDigest, tokenHash(expired)));
    expect(await consume(expired)).toBeNull();
    const corrupt = await issue();
    await f.scope.db
      .update(protocolTransientStates)
      .set({ payload: { version: 1, tokenDigestHex: "invalid" } })
      .where(eq(protocolTransientStates.handleDigest, tokenHash(corrupt)));
    expect(await consume(corrupt)).toBeNull();
  } finally {
    await f.close();
  }
});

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

const reauthenticationParameters: { parameters: Record<string, string>; signedIn: boolean }[] = [
  { parameters: { prompt: "login" }, signedIn: false },
  { parameters: { max_age: "0" }, signedIn: false },
  { parameters: { prompt: "login" }, signedIn: true },
  { parameters: { max_age: "0" }, signedIn: true },
  { parameters: { max_age: "1" }, signedIn: true },
];
test.each(reauthenticationParameters)("Custom SSO checks authentication for %p", async ({ parameters, signedIn }) => {
  const f = await businessFixture(redisHarness());
  try {
    const query = new URLSearchParams({ client: "app", redirectUrl: "https://app.example/callback", ...parameters });
    if (parameters.max_age === "1") await Bun.sleep(1050);
    const started = await f.request(`/sso/authorize?${query}`, {
      headers: signedIn ? { Cookie: `global_session=${f.root}` } : {},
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

    const inspected = await f.customLogin.inspectLoginContinuation(continuation, {
      browserBinding,
      globalSessionToken: f.root,
    });
    expect(inspected).toMatchObject({ decision: "login", existingSessionToken: f.root });

    const resume = () => f.request(`/sso/resume${login.search}`, { headers });
    const refused = await resume();
    expect(refused.status).toBe(400);
    expect(refused.headers.getSetCookie()).toEqual([]);

    const refreshed = await f.kernel.run(async (sessions) => {
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("Test session unavailable");
      return await sessions.reauthenticateObservedUserSession(root.value, ["sms"]);
    });
    expect(refreshed.status).toBe("reauthenticated");
    if (refreshed.status !== "reauthenticated") throw new Error("Expected reauthenticated root");
    if (parameters.max_age !== "1") {
      const otherTab = await f.request(`/sso/login-guard${login.search}`, { headers });
      expect((await otherTab.json()).data).toMatchObject({ decision: "login", reauth: true });
      expect((await resume()).status).toBe(400);
      const complete = await f.customLogin.prepareLogin(continuation, browserBinding, f.root);
      await complete(refreshed.value.userSession.userSessionId);
    }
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

test("a stale Custom SSO resume cannot issue a code after a concurrent login binds another root", async () => {
  const f = await fixture(redisHarness());
  try {
    const initial = await f.customSso.authorize({
      clientCode: "iam",
      redirectUrl: "https://app.example/callback",
      state: "original",
    });
    if (initial.kind !== "login") throw new Error("Missing login");
    const { continuation, browserBinding } = initial;
    const resume = (token: string) =>
      f.app.request(`/sso/resume?ssoReturn=${continuation}`, {
        headers: { Cookie: `custom_sso_continuation=${browserBinding}; global_session=${token}` },
      });
    const staleRoot = await f.login();
    const current = await f.login();
    const root = await f.kernel.run((sessions) => sessions.resolveUserSession(current));
    if (root.status !== "resolved") throw new Error("Missing root");
    const complete = await f.customLogin.prepareLogin(continuation, browserBinding);
    f.scope.afterNext("open", async () => complete(root.value.userSession.userSessionId));
    const stale = await resume(staleRoot);
    expect(stale.status).toBe(400);
    expect(stale.headers.has("Location")).toBe(false);
    const result = await resume(current);
    const callback = new URL(result.headers.get("location") ?? "");
    expect(callback.searchParams.get("state")).toBe("original");
    const record = await f.codes.inspectCode("iam", callback.searchParams.get("code") ?? "");
    expect(record?.userSessionId).toBe(root.value.userSession.userSessionId);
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
      await f.close();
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
    expect(f.state.permissionReads).toBe(0);
    const callback = new URL(resumed.headers.get("location")!);
    expect(callback.origin + callback.pathname).toBe("https://app.example/callback");
    expect(callback.searchParams.get("state")).toBe("opaque-state");
    const code = callback.searchParams.get("code")!;
    expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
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
    await f.kernel.run(async (sessions) => {
      const relation = await sessions.resolveClientSessionForUse({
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
    await f.close();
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
    {
      f.codes.failQuery("authorization_code");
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
    await f.close();
  }
});

test("candidate root UserInfo keeps Client delivery, published facts and one permission through in-flight completion", async () => {
  const f = await fixture(redisHarness());
  try {
    const token = await f.login();
    const headers = { Client: "iam", Cookie: `global_session=${token}` };
    expect(f.state.permissionReads).toBe(1);
    f.state.permissionReads = 0;
    f.duringFacts(async () => {
      await f.scope.setPermission(f.subjectIdentifier, "disabled");
    });
    const first = await f.app.request("/sso/user-info", { headers });
    expect(first.status).toBe(200);
    expect(f.state.permissionReads).toBe(0);
    expect(f.state.factsReads).toBe(1);
    const denied = await f.app.request("/sso/user-info", { headers });
    expect(denied.status).toBe(401);
    expect(denied.headers.get("set-cookie")).toContain("Max-Age=0");
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.scope.bumpVersion(f.subjectIdentifier);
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
    await f.close();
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
    await f.scope.setPermission(f.subjectIdentifier, "unknown");
    const unknown = await f.app.request(path, { headers });
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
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
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    const after = await f.app.request(path, { headers });
    const afterBody = await after.json();
    expect(afterBody).toMatchObject({ data: { decision: "login" } });
    expect(after.headers.getSetCookie()).toEqual([expect.stringMatching(/global_session=;.*Max-Age=0/u)]);
  } finally {
    await f.close();
  }
});

test("candidate sub-only delivery avoids Facts, never falls back from a cookie, and logout revokes derived access", async () => {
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
    const child = await f.kernel.run(async (sessions) => {
      const root = await sessions.authenticateRoot(token);
      if (root.status !== "resolved") throw new Error("Missing root");
      const child = await sessions.openClientSession(root.value, { clientId: "application", protocol: "oidc" });
      if (child.status !== "created" && child.status !== "reused") throw new Error("Missing child");
      return child.value.clientSession;
    });

    const logout = await f.app.request("/sso/logout?redirectUrl=https%3A%2F%2Fiam.example", {
      headers: { Cookie: `global_session=${token}` },
    });
    expect(logout.status).toBe(302);
    const access = await f.kernel.run((sessions) =>
      sessions.resolveClientSessionForUse({
        userSessionId: child.userSessionId,
        clientSessionId: child.clientSessionId,
        clientId: child.clientId,
      }),
    );
    expect(access.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("issued Token authenticates and logs out after callback changes", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const response = await f.exchange(await f.authorize());
    expect(response.status).toBe(200);
    const {
      data: { sid },
    } = await response.json();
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
});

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
    },
  });
  const f = await businessFixture(redisHarness(), {
    ...warm.subject,
    businessClientCode,
    clients: snapshots.client,
    credentials: createClientSecretAuthenticator(
      {
        async loadActiveSlots(code) {
          sourceReads.credential++;
          if (code !== businessClientCode) throw new Error("Unexpected SSO Client Secret");
          return [testSsoSlot(code, "business-secret")];
        },
        async recordPreviousSlotUsed() {},
      },
      testSsoPeppers,
    ),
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
    await f.scope.setPermission(f.subjectIdentifier, "unknown");
    const unknown = await useCookie();
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.scope.bumpVersion(f.subjectIdentifier);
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

    await f.roots.logout(freshRoot);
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
      expect(code).toMatch(/^ac_[A-Za-z0-9_-]{43}$/u);
      expect(data.ttl).toBeGreaterThan(0);
      const before = await f.codes.inspectToken(data.sid);
      expect(before?.record.protocol).toBe("custom_sso");
      expect(data.sid).not.toBe(before?.record.clientSessionId);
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
    await f.scope.setPermission(f.subjectIdentifier, permission);
    const response = await authorize();
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.Maintenance });
    expect(response.headers.getSetCookie()).toEqual([]);

    f.setClient(initial);
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    expect((await authorize()).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("silent authorization distinguishes session loss from a storage failure", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const redirectUrl = "https://app.example/callback";
    const query = new URLSearchParams({ client: "app", redirectUrl, prompt: "none", state: "opaque" });
    const authorize = () => f.request(`/sso/authorize?${query}`, { headers: { Cookie: `global_session=${f.root}` } });
    f.scope.failNext("open");
    const outage = await authorize();
    expect(outage.status).toBe(503);
    expect(outage.headers.get("Retry-After")).toBe("3");
    expect(outage.headers.getSetCookie()).toEqual([]);

    const shortRoot = await f.login();
    await f.scope.db
      .update(userSessions)
      .set({ expiresAt: new Date(Date.now() + 900) })
      .where(eq(userSessions.tokenDigest, tokenHash(shortRoot)));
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

test("identity-only exchange, UserInfo and Gateway authorization skip Subject Facts", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const client = f.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom SSO Client");
    f.setClient({
      ...client,
      ssoConfig: { ...client.ssoConfig, subjectClaims: [SubjectClaim.SubjectIdentifier] },
    });
    const response = await f.exchange(await f.authorize());
    expect(response.status).toBe(200);
    const { data } = await response.json();
    expect(data.subject).toEqual({ version: 5, subjectIdentifier: f.subjectIdentifier });
    const minimalResponse = await f.use(data.sid);
    expect((await minimalResponse.json()).data).toEqual({
      version: 5,
      subjectIdentifier: f.subjectIdentifier,
    });
    const authz = await f.use(data.sid, "app", true);
    expect(JSON.parse(Buffer.from(authz.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
    });
    expect(f.state.factsReads).toBe(0);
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

test("a session lookup failure inside the exchange returns 503 and consumes the code", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    f.codes.failQuery('from "client_session"');
    const failed = await f.exchange(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect((await f.exchange(code)).status).toBe(400);
    expect(await f.codes.tokenInventory()).toEqual([]);
    expect((await f.exchange(await f.authorize())).status).toBe(200);
    expect(f.audits).toMatchObject([{ action: "auth.login.local", outcome: "success" }]);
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
    expect(failed.headers.get("X-IAM-Token-Compensation")).toBe("removed");
    expect(f.audits).toEqual([]);
    expect(await f.codes.inspectCode("app", code)).toBeNull();
    expect(await f.codes.tokenInventory()).toEqual([]);
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test.each(["access_token", "issued_token_digest"])(
  "business exchange rolls back issuance after a %s write failure",
  async (fault) => {
    const f = await businessFixture(redisHarness());
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      f.codes.failQuery(fault === "access_token" ? 'insert into "access_token"' : 'set "issued_token_digest"');
      const status = 503;
      const response = await f.exchange(code);
      expect(response.status).toBe(status);
      expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe(
        fault === "access_token" ? "not_attempted" : "removed",
      );
      expect((await f.scope.inspect(target)).record?.state).toBe("active");
      expect(await f.codes.inspectCode("app", code)).toBeNull();
      expect(await f.codes.tokenInventory()).toEqual([]);
      expect(f.audits).toEqual([]);
    } finally {
      await f.close();
    }
  },
);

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
    if (!original) throw new Error("Expected authorization code");
    for (const { submitted, secret, client, status, consumption = "not_attempted" } of [
      { submitted: code, secret: "wrong", status: 401 },
      { submitted: code, secret: "unknown", status: 503 },
      { submitted: code, client: "other", status: 400, consumption: "missing" },
      { submitted: "malformed", status: 400 },
      { submitted: `ac_${"x".repeat(43)}`, status: 400, consumption: "missing" },
    ]) {
      const response = await f.exchange(submitted, secret, "", "https://app.example/callback", client);
      expect(response.status).toBe(status);
      expect(response.headers.get("X-IAM-Code-Consumption")).toBe(consumption);
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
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
  { fault: "session-id", status: 400, consumption: "consumed" },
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
    if (fault === "session-id") await f.codes.replaceCode("app", code, { userSessionId: randomUUID() });
    if (fault === "payload-expiry") await f.codes.replaceCode("app", code, { expiresAt: Date.now() - 1 });
    if (fault === "permission") await f.scope.setPermission(f.subjectIdentifier, "disabled");
    if (fault === "projection")
      f.duringFacts(async () => {
        throw new Error("projection failed");
      });
    const submitted = fault === "missing" ? `ac_${"x".repeat(43)}` : code;
    const redirect =
      fault === "redirect-format" ? "broken" : fault === "redirect-mismatch" ? "https://other.example" : undefined;
    const response = await f.exchange(
      submitted,
      "business-secret",
      fault === "query" ? "?token=invalid" : "",
      redirect,
    );
    expect(response.status).toBe(status);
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
    const preserved = consumption === "not_attempted" || fault === "missing";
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
    for (const status of ["removed", "missing"]) {
      const replay = await f.exchange(first);
      expect(replay.status).toBe(400);
      expect(replay.headers.get("X-IAM-Code-Consumption")).toBe("missing");
      expect(replay.headers.get("X-IAM-Token-Compensation")).toBe(status);
      expect((await f.use(firstToken.sid)).status).toBe(401);
      expect((await f.use(siblingToken.sid)).status).toBe(200);
    }
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("root termination denies the token and preserves unrelated sessions", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const { data } = await (await f.exchange(code)).json();
    const otherRoot = await f.login();
    const otherCode = await f.authorize("app", otherRoot);
    const other = await (await f.exchange(otherCode)).json();

    await f.kernel.run(async (sessions) => {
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

test("Custom SSO business HTTP flows reuse cached subject facts", async () => {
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

    expect(f.sourceReads).toEqual({ client: 0, credential: 3 });
    expect(f.observations.factsHits).toBeGreaterThan(before.factsHits);
    expect(f.observations).toMatchObject({ factsSourceReads: 0, factsSql: 0 });
  } finally {
    await f.close();
  }
});

test("terminating the original root revokes the child and prevents exchange", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const next = await f.authorize();
    const target = await f.target(next);

    const before = await f.scope.inspect(target);
    await f.kernel.run(async (sessions) => {
      const root = await sessions.resolveUserSession(f.root);
      if (root.status !== "resolved") throw new Error("root missing");
      await sessions.revokeObservedUserSession(root.value);
    });
    const failed = await f.exchange(next);
    expect(failed.status).toBe(401);
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(await f.codes.inspectCode("app", next)).toBeNull();
    expect(before.record?.state).toBe("active");
    expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("new protocol marker does not invalidate old Token, but protocol selection and account generation independently gate use", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const code = await f.authorize();
    const { data } = await (await f.exchange(code)).json();
    await f.kernel.run(async (sessions) => {
      const root = await sessions.authenticateRoot(f.root);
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
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    expect((await f.use(data.sid)).status).toBe(401);
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.scope.bumpVersion(f.subjectIdentifier);
    expect((await f.use(data.sid)).status).toBe(401);
    const newRoot = await f.login();
    const newCode = await f.authorize("app", newRoot);
    const newToken = await (await f.exchange(newCode)).json();
    expect((await f.use(newToken.data.sid)).status).toBe(200);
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
    const current = await f.kernel.run((sessions) => sessions.resolveUserSession(currentRoot));
    expect(current.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("a failed application logout lookup returns 503 and leaves the token usable", async () => {
  const f = await businessFixture(redisHarness());
  try {
    const response = await f.exchange(await f.authorize());
    const {
      data: { sid },
    } = await response.json();
    f.scope.afterNext("resolveUser", async () => f.scope.failNext("resolveUser"));
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token: sid })}`);
    expect(logout.status).toBe(503);
    expect((await f.use(sid)).status).toBe(200);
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
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    const permissionReads = f.state.permissionReads;
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token })}`);
    expect(logout.status).toBe(302);
    expect(f.state.permissionReads).toBe(permissionReads);
    const original = await f.kernel.run((sessions) => sessions.resolveUserSession(f.root));
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    const unrelated = await f.kernel.run((sessions) => sessions.resolveUserSession(other));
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
      const root = await f.kernel.run((sessions) => sessions.resolveUserSession(f.root));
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
    const opened = await f.kernel.run(async (sessions) => {
      const root = await sessions.authenticateRoot(f.root);
      if (root.status !== "resolved") throw new Error("Expected root");
      return await sessions.openClientSession(root.value, { clientId: "app", protocol: "oidc" });
    });
    expect(opened.status).toBe("reused");
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token: body.data.sid })}`);
    expect(logout.status).toBe(302);
    const root = await f.kernel.run((sessions) => sessions.resolveUserSession(f.root));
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
