import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  ClientSnapshotUnavailableError,
  type ClientSnapshotValue,
  ClientSnapshotValueSchema,
} from "@iam/client-snapshot";
import { createClientSnapshots } from "@iam/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@iam/client-snapshot/credentials";
import {
  ApiErrorCode,
  ClientSsoCallbackType,
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
  SubjectClaim,
  UserStatus,
} from "@iam/contracts";
import { CustomSsoManagedFailure } from "@iam/custom-sso";
import { CustomSsoSubjectProjectionSchema } from "@iam/custom-sso/wire";
import { createClientSnapshotRepository } from "@iam/db/client-snapshot";
import {
  clients,
  customAttributeDefinitions,
  employments,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizations,
  positions,
  roleInclusions,
  roles,
  users,
} from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { publishUserDocument } from "@iam/documents/testing";
import {
  createDocumentFactsCacheRecord,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
} from "@iam/documents/user/subject-facts";
import { SubjectAccessUnavailableError } from "@iam/subject-access";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { apiRedis, resetApiRedisTestDatabase } from "../support/fixture-lifecycle";
import { createWarmSubjectFixture } from "../support/warm-subject.fixture";
import { type CustomSsoFixtureOptions, fixture } from "./custom-sso.fixture";

const getDatabase = useDrizzlePostgresTestHarness();
afterEach(resetApiRedisTestDatabase);

test.each(["https://internal.example", "https://public.example"])(
  "Custom login stays on entry %s and derives its managed callback from the business origin",
  async (origin) => {
    const f = await fixture();
    try {
      f.setClient({
        ...f.getClient(),
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          callbackType: ClientSsoCallbackType.Managed,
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
  const f = await fixture();
  try {
    const query = new URLSearchParams({
      client: "iam",
      redirectUrl: "https://app.example/callback",
      state: "opaque-state",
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
        callbackType: ClientSsoCallbackType.Business,
        callbackEndpoint: "https://app.example/callback",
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
    expect(fresh.status).not.toBe(302);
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
    expect(switched.status).not.toBe(302);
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
      redeemer: "business",
      callbackEndpoint: "https://app.example/callback",
      redirectUrl: "https://app.example/callback",
      state: "opaque-state",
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
  } finally {
    await f.scope.close();
  }
});

test("Custom SSO preserves the continuation during admission failure and issues only one Code on concurrent resume", async () => {
  const bothEvaluating = Promise.withResolvers<void>();
  const finishAdmission = Promise.withResolvers<void>();
  let admissionUnavailable = true;
  let evaluating = 0;
  const f = await fixture({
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

test("Custom candidate concurrent authorization binds exact instances and fixed Code deadlines", async () => {
  const f = await fixture();
  try {
    const token = await f.login();
    const request = (client: string) =>
      f.app.request(`/sso/authorize?${new URLSearchParams({ client, redirectUrl: "https://app.example/callback" })}`, {
        headers: { Cookie: `global_session=${token}` },
      });
    const responses = await Promise.all(Array.from({ length: 8 }, () => request("iam")));
    const records = [];
    for (const response of responses) {
      expect(response.status).toBe(302);
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
      const record = await f.codes.inspectCode("iam", code);
      expect(record).not.toBeNull();
      records.push(record!);
      const wrongClient = await f.codes.inspectCode("other", code);
      expect(wrongClient).toBeNull();
      const wrongRoot = await f.codes.inspectCode(
        "iam",
        `${code.split(".")[0]}.${randomUUID()}.${record!.clientSessionId}`,
      );
      expect(wrongRoot).toBeNull();
    }
    expect(new Set(records.map((record) => record.clientSessionId)).size).toBe(1);
    const original = records[0]!;
    expect(original.expiresAt - original.issuedAt).toBe(30000);
    const other = await request("other");
    const otherCode = new URL(other.headers.get("location")!).searchParams.get("code")!;
    const otherRecord = await f.codes.inspectCode("other", otherCode);
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.resolveUserSession(token);
      if (root.status !== "resolved") throw new Error("missing root");
      expect(root.value.userSession.expiresAt - root.value.userSession.createdAt).toBe(120000);
      const switched = await sessions.openClientSession(root.value, { clientId: "iam", protocol: "oidc" });
      if (switched.status !== "created" && switched.status !== "reused") throw new Error("missing client");
      expect(switched.value.clientSession.clientSessionId).toBe(original.clientSessionId);
    });
    const reused = await request("iam");
    const reusedRecord = await f.codes.inspectCode(
      "iam",
      new URL(reused.headers.get("location")!).searchParams.get("code")!,
    );
    expect(reusedRecord!.clientSessionId).toBe(original.clientSessionId);
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const current = await sessions.resolveClientSessionForUse({
        clientId: "iam",
        userSessionId: original.userSessionId,
        clientSessionId: original.clientSessionId,
      });
      if (current.status !== "resolved") throw new Error("missing relation");
      expect(current.value.clientSession.protocol).toBe("custom_sso");
      const revoked = await sessions.revokeObservedClientSession(current.value);
      expect(revoked.status).toBe("terminated");
      const remaining = await sessions.resolveClientSessionForUse({
        clientId: "other",
        userSessionId: otherRecord!.userSessionId,
        clientSessionId: otherRecord!.clientSessionId,
      });
      expect(remaining.status).toBe("resolved");
    });
    const next = await request("iam");
    const nextRecord = await f.codes.inspectCode(
      "iam",
      new URL(next.headers.get("location")!).searchParams.get("code")!,
    );
    expect(nextRecord!.clientSessionId).not.toBe(original.clientSessionId);
    const oldCode = new URL(responses[0]!.headers.get("location")!).searchParams.get("code")!;
    const unchanged = await f.codes.inspectCode("iam", oldCode);
    expect(unchanged).toEqual(original);
  } finally {
    await f.scope.close();
  }
});

test("Custom callback type controls authorization independently of path and host", async () => {
  const f = await fixture();
  try {
    const token = await f.login();
    const cases: Array<[string, ClientSsoCallbackType]> = [
      ["https://iam.example/sso/callback", ClientSsoCallbackType.Business],
      ["https://business.example/sso/callback", ClientSsoCallbackType.Managed],
      ["https://iam.example/another/callback", ClientSsoCallbackType.Managed],
      ["https://iam.example:444/sso/callback", ClientSsoCallbackType.Business],
    ];
    for (const [callbackEndpoint, redeemer] of cases) {
      f.setClient({
        ...f.getClient(),
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          ...(redeemer === ClientSsoCallbackType.Business
            ? { callbackType: redeemer, callbackEndpoint: callbackEndpoint! }
            : { callbackType: ClientSsoCallbackType.Managed }),
          validRedirectUrls: ["https://app.example/callback"],
          subjectClaims: [SubjectClaim.SubjectIdentifier],
        },
      });
      const response = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback", {
        headers: {
          Cookie: `global_session=${token}`,
          Host: "iam.example",
          Forwarded: "host=iam.example;proto=https",
        },
      });
      expect(response.status).toBe(302);
      const callback = new URL(response.headers.get("location")!);
      expect(callback.origin + callback.pathname).toBe(
        redeemer === ClientSsoCallbackType.Managed ? "https://app.example/sso/callback" : callbackEndpoint!,
      );
      const record = await f.codes.inspectCode("iam", callback.searchParams.get("code")!);
      expect(record!.redeemer).toBe(redeemer!);
      expect(record!.state).toBeUndefined();
    }
    f.scope.afterNext("resolveUser", async () => {
      f.setClient({ ...f.getClient(), ssoEnabled: false });
    });
    const accepted = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback", {
      headers: { Cookie: `global_session=${token}` },
    });
    expect(accepted.status).toBe(302);
    const later = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback", {
      headers: { Cookie: `global_session=${token}` },
    });
    expect(later.status).not.toBe(302);
  } finally {
    await f.scope.close();
  }
});

test("Custom Code expiry is clipped to original ClientSession and natural expiry leaves no usable record", async () => {
  for (const ttl of [300, 1]) {
    const f = await fixture({ codeTtlSeconds: ttl });
    try {
      const token = await f.login();
      const response = await f.app.request("/sso/authorize?client=iam&redirectUrl=https://app.example/callback", {
        headers: { Cookie: `global_session=${token}` },
      });
      const code = new URL(response.headers.get("location")!).searchParams.get("code")!;
      const record = await f.codes.inspectCode("iam", code);
      expect(record).not.toBeNull();
      await f.operations.run(async (operation) => {
        const relation = await f.kernel.forOperation(operation).resolveClientSessionForUse({
          clientId: "iam",
          userSessionId: record!.userSessionId,
          clientSessionId: record!.clientSessionId,
        });
        if (relation.status !== "resolved") throw new Error("Missing relationship");
        expect(record!.expiresAt).toBeLessThanOrEqual(relation.value.userSession.expiresAt);
        if (ttl === 300) expect(record!.expiresAt).toBe(relation.value.clientSession.expiresAt);
      });
      if (ttl === 1) {
        await new Promise((resolve) => setTimeout(resolve, 1100));
        const expired = await f.codes.inspectCode("iam", code);
        expect(expired).toBeNull();
      }
    } finally {
      await f.scope.close();
    }
  }
});

test("Custom state failure and wrong continuation keep the browser root and never deliver a Code", async () => {
  const f = await fixture();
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
  const f = await fixture();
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
    f.state.generation = randomUUID();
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

test("logout checks enabled Custom SSO and OIDC registrations before altering the browser session", async () => {
  const { db } = getDatabase();
  const custom = {
    protocol: ClientSsoProtocol.CustomSso,
    callbackType: ClientSsoCallbackType.Managed,
    validRedirectUrls: ["https://business.example/return/*"],
    subjectClaims: [SubjectClaim.SubjectIdentifier],
  } satisfies NonNullable<ClientSnapshotValue["ssoConfig"]>;
  const oidc = {
    protocol: ClientSsoProtocol.Oidc,
    clientType: OidcClientType.Public,
    redirectUris: ["https://rp.example/callback"],
    postLogoutRedirectUris: ["https://rp.example/logout?complete=yes"],
    allowedScopes: [OidcScope.OpenId],
  } satisfies NonNullable<ClientSnapshotValue["ssoConfig"]>;
  const defaults = { clientSecret: "internal-secret", extAttributes: {}, ssoEnabled: true };
  await db.insert(clients).values([
    { ...defaults, clientCode: "business", clientName: "Business", ssoConfig: custom },
    { ...defaults, clientCode: "oidc", clientName: "OIDC", ssoConfig: oidc },
    {
      ...defaults,
      clientCode: "disabled",
      clientName: "Disabled",
      status: ClientStatus.Disable,
      ssoConfig: { ...custom, validRedirectUrls: ["https://disabled.example/logout"] },
    },
    {
      ...defaults,
      clientCode: "deleted",
      clientName: "Deleted",
      isDelete: true,
      ssoConfig: { ...custom, validRedirectUrls: ["https://deleted.example/logout"] },
    },
    {
      ...defaults,
      clientCode: "sso-off",
      clientName: "SSO disabled",
      ssoEnabled: false,
      ssoConfig: { ...custom, validRedirectUrls: ["https://sso-off.example/logout"] },
    },
  ]);
  const repository = createClientSnapshotRepository(db);
  let unavailable: "registry" | "snapshot" | undefined;
  const f = await fixture({
    async listEnabledSsoRedirectTargets() {
      if (unavailable === "registry") throw new Error("Database unavailable");
      return await repository.listEnabledSsoRedirectTargets();
    },
    clients: {
      async acquire(code) {
        if (unavailable === "snapshot") throw new ClientSnapshotUnavailableError();
        const row = await repository.loadClient(code);
        return row ? { kind: "present", value: ClientSnapshotValueSchema.parse(row) } : { kind: "absent" };
      },
    },
  });
  try {
    const token = await f.login();
    const headers = { Cookie: `global_session=${token}` };
    const logout = (query: { client?: string; redirectUrl?: string }, init?: RequestInit) =>
      f.app.request(`/sso/logout?${new URLSearchParams(query)}`, init);
    for (const [redirectUrl, client] of [
      ["/admin", undefined],
      ["https://iam.example/portal/login", undefined],
      ["https://business.example/return/done?keep=yes", "business"],
      ["https://business.example/return/done?keep=yes", undefined],
      ["https://rp.example/logout?complete=yes", "oidc"],
      ["https://rp.example/logout?complete=yes", undefined],
    ] as const) {
      const response = await logout({ redirectUrl, ...(client ? { client } : {}) });
      expect(response.status).toBe(302);
      expect(response.headers.get("Location")).toBe(redirectUrl);
    }

    for (const query of [
      { redirectUrl: "https://iam.internal/portal/login" },
      { redirectUrl: "https://unregistered.example/logout" },
      { redirectUrl: "javascript:alert(1)" },
      { redirectUrl: "//unregistered.example/" },
      { redirectUrl: "https://user:pass@iam.example/" },
      { redirectUrl: "https://rp.example:443/logout?complete=yes", client: "oidc" },
      ...["disabled", "deleted", "sso-off"].flatMap((client) => {
        const redirectUrl = `https://${client}.example/logout`;
        return [{ client, redirectUrl }, { redirectUrl }];
      }),
    ]) {
      const response = await logout(query, { headers });
      expect(response.status).toBe(400);
      expect(response.headers.get("Location")).toBeNull();
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
    for (const source of ["registry", "snapshot"] as const) {
      unavailable = source;
      const response = await logout(
        {
          redirectUrl: "https://business.example/return/done",
          ...(source === "snapshot" ? { client: "business" } : {}),
        },
        { headers },
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("Retry-After")).toBe("3");
      expect(response.headers.get("Set-Cookie")).toBeNull();
    }
    const stillActive = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).resolveUserSession(token),
    );
    expect(stillActive.status).toBe("resolved");

    const response = await logout({}, { headers });
    expect(response.status).toBe(302);
    expect(response.headers.get("Location")).toBe("/portal/login");
    expect(response.headers.get("Set-Cookie")).toContain("Max-Age=0");
    const terminated = await f.operations.run((operation) =>
      f.kernel.forOperation(operation).resolveUserSession(token),
    );
    expect(terminated.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("unified login guard preserves temporary Cookie state and logout terminates the observed root", async () => {
  const f = await fixture();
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
  const f = await fixture();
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
    } = await apiRedis.openScope("custom-sso-legacy", ["legacy"]);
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

async function businessFixture(options: CustomSsoFixtureOptions = {}) {
  const resources = createTestResourceCleanupStack();
  try {
    const f = await fixture(options);
    resources.registerCleanup(f.close);
    const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: f.app.fetch });
    resources.registerCleanup(() => server.stop(true));
    const close = apiRedis.registerStopExecutor(resources.close);
    const request = (path: string, init?: RequestInit) =>
      fetch(new URL(path, server.url), { ...init, redirect: "manual" });
    const root = await f.login();
    async function authorize(
      client = f.businessClientCode,
      bearer = root,
      redirectUrl = "https://app.example/callback",
    ) {
      const response = await request(`/sso/authorize?${new URLSearchParams({ client, redirectUrl })}`, {
        headers: { Cookie: `global_session=${bearer}` },
      });
      expect(response.status).toBe(302);
      return new URL(response.headers.get("location")!).searchParams.get("code")!;
    }
    const exchange = (
      code: string,
      secret = "business-secret",
      suffix = "",
      redirect = "https://app.example/callback",
      client = f.businessClientCode,
      forwardedFor?: string,
    ) =>
      request(`/sso/token${suffix}`, {
        method: "POST",
        headers: {
          Authorization: `Basic ${Buffer.from(`${client}:${secret}`).toString("base64")}`,
          ...(forwardedFor === undefined ? {} : { "X-Forwarded-For": forwardedFor }),
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ code, redirect_uri: redirect }),
      });
    const use = (sid: string, client = f.businessClientCode, authz = false) =>
      request(authz ? "/sso/authz" : "/sso/user-info", {
        headers: { Authorization: sid, Client: client, "X-Forwarded-Uri": "/home" },
      });
    async function target(code: string, client = f.businessClientCode) {
      return await f.operations.run(async (operation) => {
        const result = await f.kernel.forOperation(operation).observeClientSessionForRevocation({
          userSessionId: code.split(".")[1]!,
          clientSessionId: code.split(".")[2]!,
          clientId: client,
        });
        if (result.status !== "resolved") throw new Error("Test target missing");
        return result.value.target;
      });
    }
    return {
      ...f,
      root,
      request,
      authorize,
      exchange,
      use,
      target,
      close,
    };
  } catch (failure) {
    return await resources.cleanupAfterFailure(failure);
  }
}

async function managedFixture() {
  const f = await businessFixture();
  const original = f.getClient();
  const config = {
    protocol: ClientSsoProtocol.CustomSso,
    callbackType: ClientSsoCallbackType.Managed,
    validRedirectUrls: ["https://app.example/callback"],
    subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName],
  } satisfies ClientSnapshotValue["ssoConfig"];
  f.setClient({ ...original, ssoConfig: config });
  const callback = (code: string, redirectUrl = "https://app.example/callback", client = "app", cookie?: string) =>
    f.request(
      `/sso/callback?${new URLSearchParams({ code, redirectUrl, client })}`,
      cookie ? { headers: { Cookie: cookie } } : undefined,
    );
  return {
    ...f,
    callback,
    config,
  };
}

test("managed callback without a configured address controls protocol parameters and delivers the managed Token", async () => {
  const f = await managedFixture();
  try {
    const authorized = await f.request("/sso/authorize?client=app&redirectUrl=https://app.example/callback", {
      headers: { Cookie: `global_session=${f.root}` },
    });
    expect(authorized.status).toBe(302);
    const callback = new URL(authorized.headers.get("Location")!);
    expect(callback.origin + callback.pathname).toBe("https://app.example/sso/callback");
    expect(callback.searchParams.has("tenant")).toBe(false);
    expect(callback.searchParams.get("client")).toBe("app");
    expect(callback.searchParams.get("redirectUrl")).toBe("https://app.example/callback");
    expect(callback.searchParams.has("state")).toBe(false);
    const delivered = await f.request(`/sso/callback${callback.search}`);
    expect(delivered.status).toBe(302);
    expect(delivered.headers.getSetCookie()).toHaveLength(1);
    const destination = new URL(delivered.headers.get("Location")!);
    expect(destination.searchParams.has("state")).toBe(false);
    const use = await f.use(destination.searchParams.get("token")!);
    expect(use.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("managed Token cannot authorize another Client", async () => {
  const f = await managedFixture();
  try {
    const code = await f.authorize();
    const callback = await f.callback(code);
    expect(callback.status).toBe(302);
    const token = new URL(callback.headers.get("Location")!).searchParams.get("token")!;
    const response = await f.request("/sso/user-info", {
      headers: { Authorization: token, Client: "other" },
    });
    expect(response.status).toBe(401);
  } finally {
    await f.close();
  }
});

test("managed Token storage prevents overwrite, compensates exactly and retains the legacy index for maintenance", async () => {
  const f = await managedFixture();
  try {
    const code = await f.authorize();
    const callback = await f.callback(code);
    expect(callback.status).toBe(302);
    const bearer = new URL(callback.headers.get("Location")!).searchParams.get("token");
    if (!bearer) throw new Error("Expected managed Token in the redirect");
    const stored = await f.codes.inspectToken(bearer);
    if (!stored) throw new Error("Expected issued Custom SSO Token");
    const { record } = stored;

    const differentRecord = { ...record, expiresAt: record.expiresAt - 1000 };
    const failure = await f.codes.saveToken(bearer, differentRecord).catch((error) => error);
    const afterCollision = await f.codes.inspectToken(bearer);
    const expiries = await f.codes.tokenKeyExpiries(bearer, record.tokenId);
    expect(failure).toMatchObject({ outcome: "corrupt" });
    expect(afterCollision?.record).toEqual(record);
    expect(expiries).toEqual([record.expiresAt, -2]);

    await f.codes.seedLegacyTokenIndex(bearer);
    const otherBearer = randomUUID();
    await f.codes.saveToken(otherBearer, differentRecord);
    const access = await f.use(bearer);
    expect(access.status).toBe(200);

    const staleCompensation = await f.codes.removeToken(bearer, differentRecord);
    expect(staleCompensation).toBe("replaced");
    const compensation = await f.codes.removeToken(bearer, record);
    expect(compensation).toBe("removed");
    const retainedIndex = await f.codes.tokenKeyExpiries(bearer, record.tokenId);
    expect(retainedIndex).toEqual([-2, record.expiresAt]);
    const otherToken = await f.codes.inspectToken(otherBearer);
    expect(otherToken?.record).toEqual(differentRecord);
    const report = await f.codes.maintenance.apply({ limit: 1000 });
    const verification = await f.codes.independentInventory();
    expect(report).toMatchObject({ matching: 2, removed: 2, unknown: 0 });
    expect(verification.matching).toBe(0);
  } finally {
    await f.close();
  }
});

test.each([
  { name: "missing Token identity", patch: { tokenId: null } },
  { name: "empty Client identity", patch: { clientCode: "" } },
  { name: "unknown field", patch: { unexpected: { sessionId: "external-session" } } },
  { name: "unknown purpose", patch: { purpose: "external" } },
])("invalid Token with $name fails authentication and remains discoverable for clearing", async ({ patch }) => {
  const f = await managedFixture();
  try {
    const code = await f.authorize();
    const callback = await f.callback(code);
    expect(callback.status).toBe(302);
    const token = new URL(callback.headers.get("Location")!).searchParams.get("token")!;
    await f.codes.replaceToken(token, patch);
    const response = await f.request("/sso/user-info", {
      headers: { Authorization: token, Client: "app" },
    });
    expect(response.status).toBe(503);
    const report = await f.codes.maintenance.inventory({ limit: 1000 });
    expect(report).toMatchObject({ matching: 1, unknown: 0 });
    const applied = await f.codes.maintenance.apply({ limit: 1000 });
    expect(applied).toMatchObject({ matching: 1, removed: 1, unknown: 0 });
    const verification = await f.codes.independentInventory();
    expect(verification.matching).toBe(0);
  } finally {
    await f.close();
  }
});

test.each(["managed", "business"])("%s Token can logout after callback classification changes", async (purpose) => {
  const f = await managedFixture();
  try {
    const businessConfig = {
      ...f.config,
      callbackType: ClientSsoCallbackType.Business,
      callbackEndpoint: "https://app.example/callback",
    };
    if (purpose === "business") f.setClient({ ...f.getClient(), ssoConfig: businessConfig });
    const code = await f.authorize();
    const response = purpose === "managed" ? await f.callback(code) : await f.exchange(code);
    const token =
      purpose === "managed"
        ? new URL(response.headers.get("Location")!).searchParams.get("token")!
        : (await response.json()).data.sid;
    f.setClient({ ...f.getClient(), ssoConfig: purpose === "managed" ? businessConfig : f.config });
    const logout = await f.request(`/sso/logout?${new URLSearchParams({ token })}`);
    expect(logout.status).toBe(302);
    const used = await f.use(token);
    expect(used.status).toBe(401);
  } finally {
    await f.close();
  }
});

test("managed concurrent callbacks have one Token delivery and keep the winner usable", async () => {
  const f = await managedFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const results = await Promise.all([f.callback(code), f.callback(code)]);
    const winner = results.find((response) => response.status === 302);
    expect(results.filter((response) => response.status === 302)).toHaveLength(1);
    const relationship = await f.scope.inspect(target);
    expect(relationship.record?.state).toBe("active");
    const bearer = new URL(winner!.headers.get("location")!).searchParams.get("token")!;
    const use = await f.use(bearer, "app", true);
    expect(use.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("managed unknown Token save with failed compensation leaves explicit residual without shared-instance termination", async () => {
  const f = await managedFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    f.codes.afterAction("saveToken", async () => {
      f.codes.failAction("removeToken");
      throw new Error("Saved Token response lost");
    });
    const response = await f.callback(code);
    expect(response.status).toBe(503);
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(response.headers.get("X-IAM-Token-Compensation")).toBe("unknown");
    expect(response.headers.get("set-cookie")).toBeNull();
    const inventory = await f.codes.tokenInventory();
    const relationship = await f.scope.inspect(target);
    expect(inventory).toHaveLength(1);
    expect(relationship.record?.state).toBe("active");
    const replay = await f.callback(code);
    expect(replay.status).not.toBe(302);
  } finally {
    await f.close();
  }
});

async function warmCustomSsoFixture({ callbackType }: { callbackType: ClientSsoCallbackType }) {
  const warm = await createWarmSubjectFixture({
    userId: 1001,
    profile: { username: "138550", name: "已发布资料", phone: null },
  });
  const businessClientCode = `warm-${randomUUID()}`;
  const sourceReads = { client: 0, credential: 0 };
  const redirectUrl = "https://app.example/callback";
  const scope = await apiRedis.openScope("custom-sso-warm", ["snapshots"]);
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
            ...(callbackType === ClientSsoCallbackType.Managed
              ? { callbackType }
              : { callbackType, callbackEndpoint: redirectUrl }),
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
  const f = await businessFixture({
    ...warm.subject,
    businessClientCode,
    clients: snapshots.client,
    credentials: createClientSecretAuthenticator(snapshots.credential),
  });
  return { ...f, observations: warm.observations, sourceReads };
}

test("managed Gateway reuses the published Subject Facts and Client Runtime Snapshot from Redis", async () => {
  const f = await warmCustomSsoFixture({ callbackType: ClientSsoCallbackType.Managed });
  try {
    const authorizeAndUse = async () => {
      const code = await f.authorize();
      const response = await f.request(
        `/sso/callback?${new URLSearchParams({ code, client: f.businessClientCode, redirectUrl: "https://app.example/callback" })}`,
      );
      expect(response.status).toBe(302);
      const bearer = new URL(response.headers.get("location")!).searchParams.get("token")!;
      const used = await f.use(bearer, f.businessClientCode, true);
      expect(used.status).toBe(200);
      expect(JSON.parse(Buffer.from(used.headers.get("X-User-Info")!, "base64").toString())).toEqual({
        version: 1,
        subjectIdentifier: f.subjectIdentifier,
        username: "138550",
        name: "已发布资料",
      });
    };
    await authorizeAndUse();
    expect(f.sourceReads).toEqual({ client: 1, credential: 0 });
    const before = { ...f.observations };
    f.sourceReads.client = 0;

    await authorizeAndUse();
    await authorizeAndUse();

    expect(f.sourceReads).toEqual({ client: 0, credential: 0 });
    expect(f.observations.barrierHits).toBeGreaterThan(before.barrierHits);
    expect(f.observations.factsHits).toBeGreaterThan(before.factsHits);
    expect(f.observations).toMatchObject({ barrierMisses: 0, factsSourceReads: 0, factsSql: 0 });
  } finally {
    await f.close();
  }
});

test("managed real HTTP delivery preserves Cookie attributes, Token lifetime, bound state and URL bearer without root Cookie authentication", async () => {
  const f = await managedFixture();
  try {
    const authorized = await f.request(
      `/sso/authorize?${new URLSearchParams({ client: "app", redirectUrl: "https://app.example/callback", state: "original-state" })}`,
      { headers: { Cookie: `global_session=${f.root}` } },
    );
    const code = new URL(authorized.headers.get("location")!).searchParams.get("code")!;
    f.setClient({
      ...f.getClient(),
      ssoConfig: { ...f.config, validRedirectUrls: ["https://changed.example/"] },
    });
    const response = await f.callback(code, undefined, undefined, "global_session=unrelated-root");
    expect(response.status).toBe(302);
    const location = new URL(response.headers.get("location")!);
    expect(location.origin + location.pathname).toBe("https://app.example/callback");
    expect(location.searchParams.get("state")).toBe("original-state");
    expect([...location.searchParams.keys()].sort()).toEqual(["state", "token"]);
    const token = location.searchParams.get("token")!;
    const stored = await f.codes.inspectToken(token);
    expect(stored?.record.purpose).toBe("managed");
    expect(token).not.toBe(code.split(".")[2]);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toHaveLength(1);
    for (const cookie of cookies) {
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Path=/");
      expect(cookie).not.toContain("Secure");
      const ttl = Number(/Max-Age=(\d+)/u.exec(cookie)![1]);
      expect(ttl).toBeLessThanOrEqual(45);
      expect(ttl).toBeGreaterThanOrEqual(stored!.remainingSeconds);
    }
    expect(f.state.factsReads).toBe(0);
    expect(f.audits.some((audit) => audit.action === "auth.login.local")).toBe(true);
    const replay = await f.callback(code);
    expect(replay.status).not.toBe(302);
    const used = await f.use(token, "app", true);
    expect(used.status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const failure of [
  "business-edit",
  "callback",
  "redirect",
  "client",
  "purpose",
  "missing",
  "corrupt",
  "consume-before",
  "consume-after",
  "permission",
  "snapshot",
]) {
  test(`managed ${failure} rejects without Token issuance or shared-instance revocation`, async () => {
    const f = await managedFixture();
    try {
      if (failure === "business-edit") {
        f.setClient({
          ...f.getClient(),
          ssoConfig: {
            ...f.config,
            callbackType: ClientSsoCallbackType.Business,
            callbackEndpoint: "https://app.example/callback",
          },
        });
      }
      const code = await f.authorize();
      const target = await f.target(code);
      let submitted = code;
      if (failure === "business-edit") f.setClient({ ...f.getClient(), ssoConfig: f.config });
      if (failure === "callback")
        await f.codes.replaceCode("app", code, { callbackEndpoint: "https://iam.example/other" });
      if (failure === "purpose") await f.codes.replaceCode("app", code, { redeemer: "business" });
      if (failure === "missing") submitted = `${"x".repeat(43)}.${code.split(".").slice(1).join(".")}`;
      if (failure === "corrupt") await f.codes.corruptCode("app", code);
      if (failure.startsWith("consume-")) f.codes.failAction("consume", failure === "consume-after");
      if (failure === "permission") f.state.permission = "unknown";
      if (failure === "snapshot") f.state.clientUnavailable = true;
      const response = await f.callback(
        submitted,
        failure === "redirect" ? "https://evil.example/" : undefined,
        failure === "client" ? "other" : "app",
      );
      expect(response.status).not.toBe(302);
      expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBeNull();
      expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
      expect(response.headers.get("X-IAM-Code-Consumption")).toBe(
        failure.startsWith("consume-")
          ? "unknown"
          : failure === "missing" || failure === "client"
            ? "missing"
            : failure === "corrupt"
              ? "corrupt"
              : "not_attempted",
      );
      const inventory = await f.codes.tokenInventory();
      const relationship = await f.scope.inspect(target);
      expect(inventory).toEqual([]);
      expect(relationship.record?.state).toBe("active");
      if (failure !== "corrupt") {
        const record = await f.codes.inspectCode("app", code);
        expect(record === null).toBe(failure === "consume-after");
      }
    } finally {
      await f.close();
    }
  });
}

for (const failure of ["save-before", "save-after"]) {
  test(`managed consumed ${failure} requires new authorization and never replays consumed Code`, async () => {
    const f = await managedFixture();
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      f.codes.failAction("saveToken", failure === "save-after");
      const failed = await f.callback(code);
      expect(failed.status).not.toBe(302);
      expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
      expect(failed.headers.get("X-IAM-Token-Compensation")).toBe(failure === "save-after" ? "removed" : "missing");
      const inventory = await f.codes.tokenInventory();
      const record = await f.codes.inspectCode("app", code);
      const relationship = await f.scope.inspect(target);
      expect(inventory).toEqual([]);
      expect(record).toBeNull();
      expect(relationship.record?.state).toBe("active");
      const replay = await f.callback(code);
      expect(replay.status).not.toBe(302);
      const fresh = await f.authorize();
      expect(fresh).not.toBe(code);
      expect(fresh.split(".")[2]).toBe(code.split(".")[2]);
      const delivered = await f.callback(fresh);
      expect(delivered.status).toBe(302);
    } finally {
      await f.close();
    }
  });
}

for (const compensationFails of [false, true]) {
  test(`managed delivery failure keeps shared relationship and reports Token compensation ${compensationFails ? "residual" : "removed"}`, async () => {
    const f = await managedFixture();
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      let issued = "";
      let failure: unknown;
      try {
        await f.operations.run((operation) =>
          f
            .customAccess!.forOperation(operation)
            .completeCallback({ code, clientCode: "app", redirectUrl: "https://app.example/callback" }, (result) => {
              issued = result.token;
              if (compensationFails) f.codes.failAction("removeToken");
              throw new Error("Response serialization failed");
            }),
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(CustomSsoManagedFailure);
      expect(failure).toMatchObject({
        consumption: "consumed",
        tokenCompensation: compensationFails ? "unknown" : "removed",
      });
      const token = await f.codes.inspectToken(issued);
      const relationship = await f.scope.inspect(target);
      expect(token !== null).toBe(compensationFails);
      expect(relationship.record?.state).toBe("active");
      const residualUse = await f.use(issued, "app", true);
      expect(residualUse.status).toBe(compensationFails ? 200 : 401);
      const oldCode = await f.callback(code);
      expect(oldCode.status).not.toBe(302);
      const fresh = await f.authorize();
      expect(fresh.split(".")[2]).toBe(code.split(".")[2]);
      const response = await f.callback(fresh);
      expect(response.status).toBe(302);
    } finally {
      await f.close();
    }
  });
}

test("managed Gateway dynamically trims published facts and preserves temporary Cookies; root, instance and account remain authoritative", async () => {
  const f = await managedFixture();
  try {
    f.state.gatewayAuditFails = true;
    const code = await f.authorize();
    const target = await f.target(code);
    const delivered = await f.callback(code);
    expect(delivered.status).toBe(302);
    const token = new URL(delivered.headers.get("location")!).searchParams.get("token")!;
    const cookie = delivered.headers.getSetCookie()[0]!.split(";")[0]!;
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
      ssoConfig: { ...f.config, subjectClaims: [SubjectClaim.SubjectIdentifier] },
    });
    const reads = f.state.factsReads;
    const minimal = await useCookie();
    expect(JSON.parse(Buffer.from(minimal.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
    });
    expect(f.state.factsReads).toBe(reads);
    f.setClient({ ...f.getClient(), ssoConfig: f.config });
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
    expect(paused.status).not.toBe(200);
    f.setClient({ ...f.getClient(), ssoEnabled: true });
    const restored = await useCookie();
    expect(restored.status).toBe(200);
    f.state.permission = "unknown";
    const unknown = await useCookie();
    expect(unknown.status).toBe(503);
    expect(unknown.headers.get("set-cookie")).toBeNull();
    f.state.permission = "enabled";
    f.state.generation = randomUUID();
    const stale = await useCookie();
    expect(stale.status).not.toBe(200);
    const terminated = await f.scope.inspect(target);
    expect(terminated.record?.state).toBe("terminated");
    const freshRoot = await f.login();
    const freshCode = await f.authorize("app", freshRoot);
    const freshDelivery = await f.callback(freshCode);
    const freshToken = new URL(freshDelivery.headers.get("location")!).searchParams.get("token")!;
    await f.scope.forgetChildIndex(freshCode.split(".")[1]!);
    await f.operations.run((operation) => f.roots.forOperation(operation).logout(freshRoot));
    const afterRoot = await f.use(freshToken, "app", true);
    expect(afterRoot.status).toBe(401);
    const old = await f.use(token, "app", true);
    expect(old.status).not.toBe(200);
  } finally {
    await f.close();
  }
});

test.each(["", "#/djDesk/orgStruct?tab=1"])(
  "business exchange consumes its Code and delivers the fixed-purpose bearer with fragment %s",
  async (fragment) => {
    const f = await businessFixture();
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
      expect(before?.record.purpose).toBe("business");
      expect(await f.codes.inspectCode("app", code)).toBeNull();
      const info = await f.use(data.sid);
      expect(info.status).toBe(200);
      expect((await info.json()).data.profile.name).toBe("已发布资料");
    } finally {
      await f.close();
    }
  },
);

test("Custom SSO delivers published custom attributes and nested Roles through Wire v5 and refreshes an existing Token", async () => {
  const employment = {
    isPrimary: true,
    organization: {
      code: "org",
      name: "组织",
      type: OrganizationType.Department,
      path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
    },
    position: { code: "position", name: "岗位" },
  };
  const responsibilities = [
    {
      type: { code: OrganizationResponsibilityTypeCode.Head, name: "负责人" },
      targetOrganization: {
        code: "target",
        name: "责任目标",
        type: OrganizationType.Department,
        path: [{ code: "target", name: "责任目标", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
        customAttributes: { cost_center: 42 },
      },
    },
  ];
  const secondaryEmployment = { ...employment, isPrimary: false, position: { code: "secondary", name: "副岗" } };
  const resources = createTestResourceCleanupStack();
  const close = apiRedis.registerStopExecutor(resources.close);
  try {
    const scope = await apiRedis.openScope("custom-sso-published-facts", ["facts"]);
    resources.registerCleanup(scope.close);
    const redis = scope.clients.facts;
    const cache = createSubjectFactsRedisCache(redis);
    const { db } = getDatabase();
    const reader = createSubjectFactsReader({ db, cache });
    const f = await businessFixture({ subjectFacts: reader });
    resources.registerCleanup(f.close);
    await db.insert(users).values({
      id: 1,
      subjectIdentifier: f.subjectIdentifier,
      username: "published",
      name: "已发布角色",
      customAttributes: { remote: false },
    });
    await db.insert(customAttributeDefinitions).values([
      { entityType: "user", code: "remote", displayName: "Remote", valueType: "boolean" },
      { entityType: "organization", code: "cost_center", displayName: "Cost center", valueType: "number" },
      { entityType: "position", code: "grade", displayName: "Grade", valueType: "text" },
    ]);
    await db.insert(organizations).values([
      {
        id: 1,
        orgCode: "org",
        orgName: "组织",
        orgType: OrganizationType.Department,
        level: OrganizationLevel.One,
        path: "/1",
        customAttributes: { cost_center: 0 },
      },
      {
        id: 2,
        orgCode: "target",
        orgName: "责任目标",
        orgType: OrganizationType.Department,
        level: OrganizationLevel.One,
        path: "/2",
        customAttributes: { cost_center: 42 },
      },
    ]);
    await db.insert(organizationClosures).values([
      { ancestorId: 1, descendantId: 1, depth: 0 },
      { ancestorId: 2, descendantId: 2, depth: 0 },
    ]);
    await db.insert(positions).values([
      { id: 1, posCode: "position", posName: "岗位", customAttributes: { grade: "p2" } },
      { id: 2, posCode: "secondary", posName: "副岗" },
    ]);
    const startTime = new Date("2026-01-01T00:00:00Z");
    await db.insert(employments).values([
      { id: 1, userId: 1, orgId: 1, posId: 1, startTime: "2026-01-01", isPrimary: true },
      { id: 2, userId: 1, orgId: 1, posId: 2, startTime: "2026-01-01" },
    ]);
    await db.insert(organizationResponsibilityAssignments).values({
      employmentId: 1,
      targetOrganizationId: 2,
      typeCode: OrganizationResponsibilityTypeCode.Head,
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      startTime,
    });
    await db.insert(clients).values([
      {
        id: 1,
        clientCode: f.businessClientCode,
        clientName: "Business",
        clientSecret: "business-secret",
        extAttributes: {},
      },
      { id: 2, clientCode: "other", clientName: "Other", clientSecret: "other-secret", extAttributes: {} },
    ]);
    await db.insert(roles).values([
      { id: 1, roleCode: "operator", roleName: "Operator", roleKind: RoleKind.Composite, clientId: 2 },
      { id: 2, roleCode: "other:bridge", roleName: "Bridge", roleKind: RoleKind.Composite, clientId: 2 },
      { id: 3, roleCode: "viewer", roleName: "Viewer", clientId: 1 },
      { id: 4, roleCode: "global:reviewer", roleName: "Reviewer", roleType: RoleType.Global },
      { id: 5, roleCode: "global:shared", roleName: "Shared", roleType: RoleType.Global },
    ]);
    await db.insert(roleInclusions).values([
      { containerRoleId: 1, memberRoleId: 2 },
      { containerRoleId: 2, memberRoleId: 3 },
      { containerRoleId: 2, memberRoleId: 4 },
    ]);
    await db.insert(roleAssignments).values([
      { roleId: 1, targetType: RoleAssignmentTargetType.Employment, targetId: 1 },
      { roleId: 5, targetType: RoleAssignmentTargetType.Organization, targetId: 1 },
    ]);
    async function publish(version: string) {
      const document = await publishUserDocument(db, 1, version);
      await cache.publish(createDocumentFactsCacheRecord(document));
    }
    await publish("1");
    const client = f.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom Client");
    f.setClient({
      ...client,
      ssoConfig: {
        ...client.ssoConfig,
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileEmployments, SubjectClaim.IamAuthorization],
      },
    });
    const response = await f.exchange(await f.authorize());
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const expected = {
      version: 5 as const,
      subjectIdentifier: f.subjectIdentifier,
      profile: {
        customAttributes: { remote: false },
        employments: [
          {
            ...employment,
            organization: { ...employment.organization, customAttributes: { cost_center: 0 } },
            position: { ...employment.position, customAttributes: { grade: "p2" } },
            responsibilities,
          },
          {
            ...secondaryEmployment,
            organization: { ...secondaryEmployment.organization, customAttributes: { cost_center: 0 } },
            responsibilities: [],
          },
        ],
      },
      authorization: {
        employments: [
          { ...employment, roles: ["global:reviewer", "global:shared", "viewer"] },
          { ...secondaryEmployment, roles: ["global:shared"] },
        ],
        roles: ["global:reviewer", "global:shared", "viewer"],
      },
    };
    expect(CustomSsoSubjectProjectionSchema.parse(data.subject)).toEqual(expected);
    const originalToken = await f.codes.inspectToken(data.sid);
    if (!originalToken) throw new Error("Expected the issued Token to exist");
    const info = await f.use(data.sid);
    expect(info.status).toBe(200);
    expect(CustomSsoSubjectProjectionSchema.parse((await info.json()).data)).toEqual(expected);
    const authz = await f.use(data.sid, f.businessClientCode, true);
    expect(authz.status).toBe(200);
    expect(JSON.parse(Buffer.from(authz.headers.get("X-User-Info")!, "base64").toString())).toEqual({
      version: 1,
      subjectIdentifier: f.subjectIdentifier,
    });
    await db.update(roles).set({ status: RoleStatus.Pause }).where(eq(roles.id, 2));
    const beforePublication = await f.use(data.sid);
    expect(beforePublication.status).toBe(200);
    expect((await beforePublication.json()).data).toEqual(expected);
    await publish("2");
    const revoked = await f.use(data.sid);
    expect(revoked.status).toBe(200);
    expect((await revoked.json()).data).toEqual({
      ...expected,
      authorization: {
        employments: [
          { ...employment, roles: ["global:shared"] },
          { ...secondaryEmployment, roles: ["global:shared"] },
        ],
        roles: ["global:shared"],
      },
    });
    await db.update(roles).set({ status: RoleStatus.Enable }).where(eq(roles.id, 2));
    await publish("3");
    const restored = await f.use(data.sid);
    expect(restored.status).toBe(200);
    expect((await restored.json()).data).toEqual(expected);
    f.setClient({
      ...client,
      ssoConfig: {
        ...client.ssoConfig,
        subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileEmployments],
      },
    });
    const trimmed = await f.use(data.sid);
    expect(trimmed.status).toBe(200);
    expect((await trimmed.json()).data).toEqual({
      version: 5,
      subjectIdentifier: f.subjectIdentifier,
      profile: expected.profile,
    });
    f.setClient({
      ...client,
      ssoConfig: { ...client.ssoConfig, subjectClaims: [SubjectClaim.SubjectIdentifier] },
    });
    const attributesOnly = await f.use(data.sid);
    expect(attributesOnly.status).toBe(200);
    expect((await attributesOnly.json()).data).toEqual({
      version: 5,
      subjectIdentifier: f.subjectIdentifier,
      profile: { customAttributes: { remote: false } },
    });
    const root = await f.use(f.root, "iam");
    expect(root.status).toBe(200);
    expect((await root.json()).data).toEqual({ version: 5, subjectIdentifier: f.subjectIdentifier });
    const currentToken = await f.codes.inspectToken(data.sid);
    expect(currentToken?.record).toEqual(originalToken.record);
  } catch (failure) {
    await resources.cleanupAfterFailure(failure);
  }
  await close();
});

test("SSO disablement pauses Token use and re-enablement restores the same Token", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const initial = f.getClient();
    f.setClient({ ...initial, ssoEnabled: false });
    const paused = await f.use(data.sid);
    expect(paused.status).not.toBe(200);
    f.setClient(initial);
    const resumed = await f.use(data.sid);
    expect(resumed.status).toBe(200);
  } finally {
    await f.close();
  }
});

test("application UserInfo reads Facts for attributes while sub-only Gateway authorization skips Facts", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const initial = f.getClient();
    const minimal = {
      protocol: ClientSsoProtocol.CustomSso,
      callbackType: ClientSsoCallbackType.Business,
      callbackEndpoint: "https://app.example/callback",
      validRedirectUrls: ["https://app.example/callback"],
      subjectClaims: [SubjectClaim.SubjectIdentifier],
    } as const;
    f.setClient({
      ...initial,
      ssoConfig: {
        ...minimal,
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

test("another authorization does not extend an existing business Token", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const before = await f.codes.inspectToken(data.sid);
    await f.authorize();
    expect((await f.codes.inspectToken(data.sid))?.record).toEqual(before?.record);
  } finally {
    await f.close();
  }
});

test("a wrong Client cannot use a business Token or invalidate its rightful use", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const response = await f.exchange(code);
    expect(response.status).toBe(200);
    const { data } = await response.json();
    const wrong = await f.use(data.sid, "other");
    expect(wrong.status).not.toBe(200);
    expect((await f.use(data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("five client authentication failures block by Client Code and IP before Code consumption", async () => {
  const f = await businessFixture();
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
      expect(failed.status).toBe(400);
      expect(await failed.json()).toMatchObject({ code: ApiErrorCode.InvalidSsoClient });
    }

    const blocked = await exchange(`${ip}, 198.51.100.4`);
    expect(blocked.status).toBe(429);
    expect(await blocked.json()).toMatchObject({ code: ApiErrorCode.SsoClientAuthRateLimited });
    const retryAfter = Number(blocked.headers.get("Retry-After"));
    expect(retryAfter).toBeGreaterThanOrEqual(1);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(blocked.headers.get("X-IAM-Code-Consumption")).toBeNull();
    expect(blocked.headers.get("X-IAM-Client-Session-Revocation")).toBeNull();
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
  const f = await businessFixture({ trustProxy: false });
  try {
    const code = await f.authorize();
    for (let attempt = 1; attempt <= 5; attempt++) {
      const failed = await f.exchange(code, "wrong", undefined, undefined, undefined, `192.0.2.${attempt}`);
      expect(failed.status).toBe(400);
    }
    const blocked = await f.exchange(code, undefined, undefined, undefined, undefined, "192.0.2.10");
    expect(blocked.status).toBe(429);
    expect(await f.codes.inspectCode("app", code)).not.toBeNull();
  } finally {
    await f.close();
  }
});

test("successful HTTP exchange clears prior client authentication failures in Redis", async () => {
  const f = await businessFixture();
  try {
    for (let round = 0; round < 2; round++) {
      const code = await f.authorize();
      for (let attempt = 0; attempt < 4; attempt++) {
        expect((await f.exchange(code, "wrong")).status).toBe(400);
      }
      expect((await f.exchange(code)).status).toBe(200);
    }
  } finally {
    await f.close();
  }
});

test("unavailable limiter Redis returns retryable 503 before touching Code or ClientSession", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const original = await f.codes.inspectCode("app", code);
    const before = await f.scope.inspect(target);
    await f.clientAuthRedis.close();

    const failed = await f.exchange(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Retry-After")).toBe("3");
    expect(await failed.json()).toMatchObject({ code: ApiErrorCode.InternalError, data: null });
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBeNull();
    expect(await f.codes.inspectCode("app", code)).toEqual(original);
    expect(await f.scope.inspect(target)).toEqual(before);
  } finally {
    await f.close();
  }
});

test("limiter Redis failure during successful delivery compensates the prepared Token", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    f.duringFacts(() => f.clientAuthRedis.close());

    const failed = await f.exchange(code);
    expect(failed.status).toBe(503);
    expect(failed.headers.get("Retry-After")).toBe("3");
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("consumed");
    expect(failed.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    expect(failed.headers.get("X-IAM-Token-Compensation")).toBe("removed");
    expect(await f.codes.inspectCode("app", code)).toBeNull();
    expect(await f.codes.tokenInventory()).toEqual([]);
    expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("business authentication and location rejection leave Code and exact relationship untouched", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    const original = await f.codes.inspectCode("app", code);
    for (const [submitted, secret, client] of [
      [code, "wrong", "app"],
      [code, "unknown", "app"],
      ["malformed", "business-secret", "app"],
      [code, "business-secret", "other"],
      [`${code.split(".")[0]}.${randomUUID()}.${code.split(".")[2]}`, "business-secret", "app"],
    ]) {
      const response = await f.exchange(submitted!, secret!, "", "https://app.example/callback", client!);
      expect(response.status).not.toBe(200);
      expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBeNull();
      expect((await f.scope.inspect(target)).record?.state).toBe("active");
      expect(await f.codes.inspectCode("app", code)).toEqual(original);
    }
  } finally {
    await f.close();
  }
});

for (const failure of [
  "missing",
  "query",
  "redirect",
  "maintenance",
  "snapshot",
  "disabled",
  "protocol",
  "callback",
  "purpose",
  "permission",
  "corrupt",
  "read-unknown",
  "consume-before",
  "consume-after",
  "projection",
  "save-before",
  "save-after",
] as const) {
  test(`business HTTP post-location ${failure} reports independent consumption/revocation and preserves unrelated sessions`, async () => {
    const f = await businessFixture();
    try {
      const code = await f.authorize();
      const other = await f.authorize("other");
      const target = await f.target(code);
      const otherTarget = await f.target(other, "other");
      const initial = f.getClient();
      let submitted = code;
      if (failure === "missing") submitted = `${"x".repeat(43)}.${code.split(".").slice(1).join(".")}`;
      if (failure === "maintenance") f.setClient({ ...initial, status: ClientStatus.Maintenance });
      if (failure === "snapshot") f.state.clientUnavailable = true;
      if (failure === "disabled") f.setClient({ ...initial, ssoEnabled: false });
      if (failure === "protocol") f.setClient({ ...initial, ssoConfig: null });
      if (failure === "callback" || failure === "purpose") {
        await f.codes.replaceCode(
          "app",
          code,
          failure === "callback" ? { callbackEndpoint: "https://other.example/callback" } : { redeemer: "managed" },
        );
      }
      if (failure === "permission") f.state.permission = "unknown";
      if (failure === "corrupt") await f.codes.corruptCode("app", code);
      if (failure === "read-unknown") f.codes.failNext();
      if (failure === "consume-before" || failure === "consume-after")
        f.codes.failAction("consume", failure === "consume-after");
      if (failure === "projection") {
        f.duringFacts(async () => {
          throw new Error("projection failed");
        });
      }
      if (failure === "save-before" || failure === "save-after")
        f.codes.failAction("saveToken", failure === "save-after");
      const response = await f.exchange(
        submitted,
        "business-secret",
        failure === "query" ? "?token=bad" : "",
        failure === "redirect" ? "https://other.example/" : "https://app.example/callback",
      );
      expect(response.status).not.toBe(200);
      expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
      const consumption = response.headers.get("X-IAM-Code-Consumption");
      expect(consumption).toBe(
        ["projection", "save-before", "save-after"].includes(failure)
          ? "consumed"
          : failure.startsWith("consume-") || failure === "read-unknown"
            ? "unknown"
            : failure === "missing"
              ? "missing"
              : failure === "corrupt"
                ? "corrupt"
                : "not_attempted",
      );
      expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
      expect((await f.scope.inspect(otherTarget)).record?.state).toBe("active");
      expect(await f.codes.tokenInventory()).toEqual([]);
      if (failure !== "corrupt") {
        const stored = await f.codes.inspectCode("app", code);
        expect(stored === null).toBe(["consume-after", "projection", "save-before", "save-after"].includes(failure));
      }
      f.setClient(initial);
      f.state.clientUnavailable = false;
      f.state.permission = "enabled";
      const fresh = await f.authorize();
      expect(fresh.split(".")[2]).not.toBe(code.split(".")[2]);
      expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
    } finally {
      await f.close();
    }
  });
}

test("concurrent business exchange has one consumer; missing loser terminates original and late winner Token is denied", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    let release!: () => void;
    let consumed!: () => void;
    const consumedSignal = new Promise<void>((resolve) => {
      consumed = resolve;
    });
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.codes.afterAction("consume", async () => {
      consumed();
      await pause;
    });
    const winner = f.exchange(code);
    await consumedSignal;
    const loser = await f.exchange(code);
    expect(loser.headers.get("X-IAM-Code-Consumption")).toBe("missing");
    expect(loser.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    release();
    const won = await winner;
    expect(won.status).toBe(200);
    const { data } = await won.json();
    expect(await f.codes.inspectToken(data.sid)).not.toBeNull();
    expect((await f.use(data.sid)).status).not.toBe(200);
    expect((await f.use(data.sid, "app", true)).status).not.toBe(200);
  } finally {
    await f.close();
  }
});

test("root termination denies Token even with missing child index; other root and later instance survive", async () => {
  const f = await businessFixture();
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
    expect((await f.use(data.sid)).status).not.toBe(200);
    expect((await f.use(other.data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const after of [false, true]) {
  test(`business revocation ${after ? "unknown committed" : "failed before write"} is distinct from burned Code and failed Token compensation`, async () => {
    const f = await businessFixture();
    try {
      const code = await f.authorize();
      const target = await f.target(code);
      f.codes.afterAction("saveToken", async () => {
        f.scope.failNext("revoke", after);
        f.codes.failAction("removeToken");
      });
      let failure: unknown;
      try {
        await f.operations.run((operation) =>
          f.customAccess!.forOperation(operation).exchange(
            {
              clientCode: "app",
              clientSecret: "business-secret",
              code,
              redirectUri: "https://app.example/callback",
            },
            () => {
              throw new Error("delivery failed");
            },
          ),
        );
      } catch (error) {
        failure = error;
      }
      expect(failure).toMatchObject({
        consumption: "consumed",
        revocation: { status: "unknown" },
        tokenCompensation: "unknown",
      });
      expect(await f.codes.inspectCode("app", code)).toBeNull();
      const inventory = await f.codes.tokenInventory();
      expect(inventory).toHaveLength(1);
      expect((await f.scope.inspect(target)).record?.state).toBe(after ? "terminated" : "active");
      const report = await f.codes.maintenance.apply({ limit: 1000 });
      expect(report.removed).toBe(1);
      expect(report.unknown).toBe(0);
      const verification = await f.codes.independentInventory();
      expect(verification.matching).toBe(0);
    } finally {
      await f.close();
    }
  });
}

test("owner maintenance clears Tokens, a legacy index and malformed Code while preserving sessions", async () => {
  const f = await businessFixture();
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
    expect(report).toMatchObject({ matching: 4, removed: 4, unknown: 0 });
    expect((await f.use(token.data.sid)).status).not.toBe(200);
    expect((await f.use(other.data.sid, "other")).status).not.toBe(200);
    const verification = await f.codes.independentInventory();
    expect(verification.matching).toBe(0);
    const sessionAfter = await f.scope.inspect(target);
    expect(sessionAfter).toEqual(sessionBefore);
  } finally {
    await f.close();
  }
});

test("Custom SSO business HTTP flows reuse warm Redis data without source reads", async () => {
  const f = await warmCustomSsoFixture({ callbackType: ClientSsoCallbackType.Business });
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

test("expired Code and unavailable original root still trigger precise post-location revocation", async () => {
  const f = await businessFixture({ codeTtlSeconds: 1 });
  try {
    const code = await f.authorize();
    await Bun.sleep(1100);
    const expired = await f.exchange(code);
    expect(expired.headers.get("X-IAM-Code-Consumption")).toBe("missing");
    expect(expired.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    const next = await f.authorize();
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const root = await sessions.observeUserSessionForRevocation(next.split(".")[1]!);
      if (root.status !== "resolved") throw new Error("root missing");
      await sessions.revokeObservedUserSession(root.value);
    });
    const failed = await f.exchange(next);
    expect(failed.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
    expect(failed.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    expect(await f.codes.inspectCode("app", next)).not.toBeNull();
  } finally {
    await f.close();
  }
});

test("known corrupted revocation reports failed and synchronous Token compensation is separate", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    let restore: (() => Promise<void>) | undefined;
    let failure: unknown;
    try {
      await f.operations.run((operation) =>
        f.customAccess!.forOperation(operation).exchange(
          {
            clientCode: "app",
            clientSecret: "business-secret",
            code,
            redirectUri: "https://app.example/callback",
          },
          async () => {
            restore = await f.scope.corruptRecord(target);
            throw new Error("delivery failed");
          },
        ),
      );
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({
      consumption: "consumed",
      revocation: { status: "failed" },
      tokenCompensation: "removed",
    });
    expect(await f.codes.tokenInventory()).toEqual([]);
    await restore?.();
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("new protocol marker does not invalidate old Token, but protocol selection and account generation independently gate use", async () => {
  const f = await businessFixture();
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
    expect((await f.use(data.sid)).status).not.toBe(200);
    f.setClient(initial);
    expect((await f.use(data.sid)).status).toBe(200);
    f.state.permission = "disabled";
    expect((await f.use(data.sid)).status).not.toBe(200);
    f.state.permission = "enabled";
    f.state.generation = randomUUID();
    expect((await f.use(data.sid)).status).not.toBe(200);
    const newRoot = await f.login();
    const newCode = await f.authorize("app", newRoot);
    const newToken = await (await f.exchange(newCode)).json();
    expect((await f.use(newToken.data.sid)).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("business failure effect deadline reports unknown without retrying or blocking forever", async () => {
  const f = await businessFixture();
  let release!: () => void;
  const pause = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    const code = await f.authorize();
    const target = await f.target(code);
    f.scope.afterNext("revoke", () => pause);
    const response = await f.exchange(code, "business-secret", "?bad=parameter");
    expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("unknown");
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
    expect((await f.scope.inspect(target)).record?.state).toBe("terminated");
    release();
    const fresh = await f.authorize();
    expect(fresh.split(".")[2]).not.toBe(code.split(".")[2]);
  } finally {
    release();
    await f.close();
  }
});

test("protocol token expiry is not extended by authorization; malformed and unavailable token state fail closed without session revocation", async () => {
  const f = await businessFixture({ tokenTtlSeconds: 1 });
  try {
    const code = await f.authorize();
    const { data } = await (await f.exchange(code)).json();
    const target = await f.target(code);
    await f.authorize();
    await Bun.sleep(1100);
    const expired = await f.use(data.sid);
    expect(expired.status).not.toBe(200);
    expect(await f.codes.inspectToken(data.sid)).toBeNull();
    expect((await f.scope.inspect(target)).record?.state).toBe("active");
    const next = await f.authorize();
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

test("splicing another Code ID never consumes the other Client or original instance record", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    const other = await f.authorize("other");
    const otherRecord = await f.codes.inspectCode("other", other);
    const forged = `${other.split(".")[0]}.${code.split(".").slice(1).join(".")}`;
    const response = await f.exchange(forged);
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe("missing");
    expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    expect(await f.codes.inspectCode("other", other)).toEqual(otherRecord);
    expect(await f.codes.inspectCode("app", code)).not.toBeNull();
    expect((await f.exchange(other, "business-secret", "", "https://app.example/callback", "other")).status).toBe(200);
  } finally {
    await f.close();
  }
});

test("Code replacement after validation is not consumed and failure revokes only the captured original instance", async () => {
  const f = await businessFixture();
  try {
    const code = await f.authorize();
    f.scope.afterNext("resolveClient", async () => {
      f.scope.afterNext("resolveClient", async () => {
        await f.codes.replaceCode("app", code, { state: "changed" });
      });
    });
    const response = await f.exchange(code);
    expect(response.headers.get("X-IAM-Code-Consumption")).toBe("changed");
    expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
    expect((await f.codes.inspectCode("app", code))?.state).toBe("changed");
    const fresh = await f.authorize();
    const freshTarget = await f.target(fresh);
    const repeated = await f.exchange(code);
    expect(repeated.headers.get("X-IAM-Client-Session-Revocation")).toBe("already_terminated");
    expect((await f.scope.inspect(freshTarget)).record?.state).toBe("active");
  } finally {
    await f.close();
  }
});

test("maintenance inventory carries SCAN overflow without exceeding the per-page work budget", async () => {
  const f = await businessFixture();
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
    expect(matching).toBe(3);
  } finally {
    await f.close();
  }
});

test("root Cookie takes precedence over query application Token during logout", async () => {
  const f = await businessFixture();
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

test("application Token logout terminates its root after the callback delivery purpose changes", async () => {
  const f = await businessFixture();
  try {
    const issued = await f.exchange(await f.authorize());
    const body = await issued.json();
    const client = f.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom config");
    f.setClient({
      ...client,
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Managed,
        validRedirectUrls: client.ssoConfig.validRedirectUrls,
        subjectClaims: client.ssoConfig.subjectClaims,
      },
    });
    const response = await f.request(`/sso/logout?${new URLSearchParams({ token: body.data.sid })}`);
    expect(response.status).toBe(302);
    const root = await f.operations.run((operation) => f.kernel.forOperation(operation).resolveUserSession(f.root));
    expect(root.status).toBe("terminated");
  } finally {
    await f.close();
  }
});

test("managed application Token logout remains available during Client Maintenance and preserves unrelated roots", async () => {
  const f = await managedFixture();
  try {
    const response = await f.callback(await f.authorize());
    expect(response.status).toBe(302);
    const token = new URL(response.headers.get("location")!).searchParams.get("token")!;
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
    const f = await businessFixture();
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
  const f = await businessFixture();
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
  const f = await fixture();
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

test("managed callbacks deliver host-only sessions to two business hosts", async () => {
  const f = await fixture();
  try {
    const iamOrigin = "https://internal.example";
    const businessOrigins = ["https://first.example", "https://second.example"];
    const jar = new Map<string, Map<string, string>>();
    jar.set(new URL(iamOrigin).hostname, new Map([["global_session", await f.login()]]));
    function cookiesFor(url: URL) {
      let cookies = jar.get(url.hostname);
      if (!cookies) {
        cookies = new Map();
        jar.set(url.hostname, cookies);
      }
      return cookies;
    }
    async function navigate(url: URL) {
      const cookies = cookiesFor(url);
      const response = await f.app.fetch(
        new Request(url, {
          redirect: "manual",
          headers: { Cookie: Array.from(cookies, ([name, value]) => `${name}=${value}`).join("; ") },
        }),
      );
      for (const header of response.headers.getSetCookie()) {
        expect(header).not.toMatch(/;\s*Domain=/iu);
        const [pair] = header.split(";");
        const separator = pair!.indexOf("=");
        cookies.set(pair!.slice(0, separator), pair!.slice(separator + 1));
      }
      return response;
    }
    f.setClient({
      ...f.getClient(),
      ssoConfig: {
        protocol: ClientSsoProtocol.CustomSso,
        callbackType: ClientSsoCallbackType.Managed,
        validRedirectUrls: businessOrigins.map((origin) => `${origin}/work/*`),
        subjectClaims: [SubjectClaim.SubjectIdentifier],
      },
    });
    for (const [index, origin] of businessOrigins.entries()) {
      const redirectUrl = `${origin}/work/done?order=123`;
      const query = new URLSearchParams({ client: "iam", redirectUrl, state: "original-state" });
      const authorize = await navigate(new URL(`/sso/authorize?${query}`, iamOrigin));
      expect(authorize.status).toBe(302);
      const callback = new URL(authorize.headers.get("location")!);
      expect(callback.origin + callback.pathname).toBe(`${origin}/sso/callback`);
      expect(callback.searchParams.get("redirectUrl")).toBe(redirectUrl);
      expect(callback.searchParams.has("state")).toBe(false);
      expect(callback.searchParams.has("tenant")).toBe(false);
      expect(cookiesFor(callback).has("global_session")).toBe(false);
      const result = await navigate(callback);
      const destination = new URL(result.headers.get("location")!);
      expect(destination.origin + destination.pathname).toBe(`${origin}/work/done`);
      expect(destination.searchParams.get("state")).toBe("original-state");
      expect(destination.searchParams.get("order")).toBe("123");
      const token = destination.searchParams.get("token");
      expect(token).toBeTruthy();
      const cookie = result.headers.getSetCookie().find((header) => header.startsWith("local_iam_session="));
      expect(cookie).toContain(`local_iam_session=${token}`);
      expect(cookie).toMatch(/;\s*Path=\/(?:;|$)/iu);
      expect(cookie).toMatch(/;\s*HttpOnly/iu);
      expect(cookie).toMatch(/;\s*SameSite=Lax/iu);
      expect(cookiesFor(destination).get("local_iam_session")).toBe(token!);
      expect(cookiesFor(destination).has("global_session")).toBe(false);
      expect(cookiesFor(new URL(businessOrigins[1 - index]!)).get("local_iam_session")).not.toBe(token!);
    }
    expect(cookiesFor(new URL(iamOrigin)).has("local_iam_session")).toBe(false);
  } finally {
    await f.close();
  }
});
