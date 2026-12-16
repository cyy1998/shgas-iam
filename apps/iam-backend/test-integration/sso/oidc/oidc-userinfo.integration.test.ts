import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { publishUserDocument, seedUserDocumentV2 } from "@backend/documents/core/testing";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@backend/documents/core/user/subject-facts";
import type { ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { revokeClientSession as revokeClient } from "@backend/identity/session-kernel/postgres";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OrganizationType,
  SubjectClaim,
} from "@iam/contracts-core";
import type { SubjectFactsSnapshot } from "@iam/contracts-core/subject-projection";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { customSsoFixture, userInfoFixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

test("UserInfo real GET/POST and form Bearer transport retain standard errors and registered Client CORS", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    const issued = await f.issue("openid profile phone iam:employments iam:authorization");
    for (const method of ["GET", "POST"]) {
      const result = await f.me(issued.access_token, method, { Origin: "https://rp.example" });
      expect(result.status).toBe(200);
      expect(await result.json()).toEqual({
        sub: f.subjectIdentifier,
        preferred_username: "test",
        name: "测试",
        phone_number: "17721462865",
        "iam:employments": [],
        "iam:authorization": { employments: [], roles: [] },
      });
      expect(result.headers.get("Access-Control-Allow-Origin")).toBe("https://rp.example");
      expect(result.headers.get("Access-Control-Allow-Credentials")).toBeNull();
      expect(result.headers.get("Cache-Control")).toBe("no-store");
      expect(result.headers.get("Pragma")).toBe("no-cache");
    }
    const form = await f.request("/oidc/me", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ access_token: issued.access_token }),
    });
    expect(form.status).toBe(200);
    const publicUnregistered = await f.me(issued.access_token, "GET", { Origin: "https://unregistered.example" });
    expect(publicUnregistered.status).toBe(200);
    expect(publicUnregistered.headers.get("Access-Control-Allow-Origin")).toBeNull();
    await f.setClient((value) => ({
      ...value,
      ssoConfig:
        value.ssoConfig?.protocol === ClientSsoProtocol.Oidc
          ? { ...value.ssoConfig, clientType: OidcClientType.Confidential }
          : null,
    }));
    const confidential = await f.me(issued.access_token, "GET", { Origin: "https://rp.example" });
    expect(confidential.status).toBe(200);
    expect(confidential.headers.get("Access-Control-Allow-Origin")).toBe("https://rp.example");
    for (const origin of ["https://unregistered.example", "null"]) {
      const response = await f.me(issued.access_token, "GET", { Origin: origin });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ sub: f.subjectIdentifier });
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(response.headers.get("Vary")).toBe("Origin");
    }
    const preflight = await f.request("/oidc/me", {
      method: "OPTIONS",
      headers: {
        Origin: "https://rp.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toBe("GET, POST");
    const discovery = await (await f.request("/oidc/.well-known/openid-configuration")).json();
    expect(discovery.userinfo_endpoint).toBe("https://iam.example/oidc/me");
    for (const method of ["GET", "POST"]) {
      const missing = await f.request("/oidc/me", { method });
      expect(missing.status).toBe(401);
      expect(missing.headers.get("WWW-Authenticate")).toBe(`Bearer realm="${f.issuer}"`);
      expect(missing.headers.get("Access-Control-Expose-Headers")).toBe("Retry-After, WWW-Authenticate");
      expect(await missing.text()).toBe("");
    }
    const invalidRequests: Array<{ path: string; options: RequestInit; status: number; code: string }> = [
      {
        path: "/oidc/me",
        options: { headers: { Authorization: "Bearer unknown" } },
        status: 401,
        code: "invalid_token",
      },
      {
        path: "/oidc/me",
        options: { headers: { Authorization: "Basic invalid" } },
        status: 400,
        code: "invalid_request",
      },
      {
        path: `/oidc/me?access_token=${issued.access_token}`,
        options: {},
        status: 400,
        code: "invalid_request",
      },
      {
        path: "/oidc/me",
        options: {
          method: "POST",
          headers: {
            Authorization: `Bearer ${issued.access_token}`,
            "Content-Type": "application/x-www-form-urlencoded",
          },
          body: new URLSearchParams({ access_token: issued.access_token }),
        },
        status: 400,
        code: "invalid_request",
      },
      {
        path: "/oidc/me",
        options: {
          method: "POST",
          headers: { Authorization: `Bearer ${issued.access_token}` },
          body: new URLSearchParams({ access_token: "" }),
        },
        status: 400,
        code: "invalid_request",
      },
    ];
    for (const input of invalidRequests) {
      const response = await f.request(input.path, input.options);
      expect(response.status).toBe(input.status);
      expect(await response.json()).toMatchObject({ error: input.code });
      expect(response.headers.get("WWW-Authenticate")).toStartWith("Bearer ");
    }
  } finally {
    await f.close();
  }
});

test("UserInfo discloses only profile after refresh without openid or phone", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    await f.setClient((value) => {
      if (value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc) throw new Error("Expected OIDC configuration");
      return { ...value, ssoConfig: { ...value.ssoConfig, refreshToken: { enabled: true } } };
    });
    const issued = await f.issue("openid profile phone");
    if (!issued.refresh_token) throw new Error("Expected Refresh Token");
    f.state.factFailure = true;
    f.state.signFailure = true;
    const response = await f.request("/oidc/token", {
      method: "POST",
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: f.clientId,
        refresh_token: issued.refresh_token,
        scope: "profile",
      }),
    });
    expect(response.status).toBe(200);
    const tokens = await response.json();
    expect(tokens.scope).toBe("profile");
    expect(tokens).not.toHaveProperty("id_token");
    f.state.factFailure = false;
    const info = await f.me(tokens.access_token);
    expect(info.status).toBe(200);
    expect(await info.json()).toEqual({ sub: f.subjectIdentifier, preferred_username: "test", name: "测试" });
  } finally {
    await f.close();
  }
});

test("UserInfo uses the Access Token scope after Client policy changes without renewing the Token or session", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    const subjectOnly = await f.issue();
    const first = await f.me(subjectOnly.access_token);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ sub: f.subjectIdentifier });
    expect(f.state.factReads).toBe(0);
    await f.scopes([OidcScope.OpenId, OidcScope.Profile]);
    const issued = await f.issue("openid profile");
    const originalToken = await f.oidcState.readToken(issued.access_token);
    const originalSession = await f.scope.inspect(issued.target);
    await f.scopes([
      OidcScope.OpenId,
      OidcScope.Profile,
      OidcScope.Phone,
      OidcScope.IamEmployments,
      OidcScope.IamAuthorization,
    ]);
    const before = { reads: f.state.reads, acquisitions: f.state.acquisitions };
    const added = await f.me(issued.access_token);
    expect(await added.json()).toEqual({
      sub: f.subjectIdentifier,
      preferred_username: "test",
      name: "测试",
    });
    expect(f.state.reads - before.reads).toBe(0);
    expect(f.state.acquisitions - before.acquisitions).toBe(1);
    await f.scopes([OidcScope.OpenId, OidcScope.Phone]);
    const afterRemoval = await f.me(issued.access_token);
    expect(afterRemoval.status).toBe(200);
    expect(await afterRemoval.json()).toEqual({
      sub: f.subjectIdentifier,
      preferred_username: "test",
      name: "测试",
    });
    expect(await f.oidcState.readToken(issued.access_token)).toEqual(originalToken);
    expect(await f.scope.inspect(issued.target)).toEqual(originalSession);
    const idClaims = JSON.parse(Buffer.from(issued.id_token.split(".")[1]!, "base64url").toString());
    expect(idClaims).toMatchObject({ name: "测试", preferred_username: "test" });
    expect(idClaims).not.toHaveProperty("phone_number");
  } finally {
    await f.close();
  }
});

test("UserInfo rejects the original access token immediately after root revocation", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    const issued = await f.issue();
    expect((await f.me(issued.access_token)).status).toBe(200);

    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const bearer = f.cookies.get("global_session");
      if (!bearer) throw new Error("Missing root cookie");
      const root = await sessions.resolveUserSession(bearer);
      if (root.status !== "resolved") throw new Error("Missing root");
      const revoked = await sessions.revokeObservedUserSession(root.value);
      expect(revoked.status).toBe("terminated");
    });
    expect((await f.me(issued.access_token)).status).toBe(401);
    expect(await f.oidcState.readToken(issued.access_token)).toBeNull();
  } finally {
    await f.close();
  }
});

test("UserInfo reports a session lookup outage without ending the session", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    const issued = await f.issue();
    f.scope.setUnavailable(true);
    expect((await f.me(issued.access_token)).status).toBe(503);
    f.scope.setUnavailable(false);
    expect((await f.me(issued.access_token)).status).toBe(200);
  } finally {
    await f.close();
  }
});
test("UserInfo protocol/enablement/maintenance changes recover original Token until exact instance is revoked", async () => {
  const f = await userInfoFixture(redisHarness());
  try {
    const issued = await f.issue();
    let original: ClientSnapshotValue;
    await f.setClient((value) => {
      original = value;
      return value;
    });
    for (const change of [
      { ssoEnabled: false },
      { status: ClientStatus.Maintenance },
      {
        ssoConfig: {
          protocol: ClientSsoProtocol.CustomSso,
          callbackEndpoints: ["https://rp.example/callback"],
          validRedirectUrls: ["https://rp.example/*"],
          subjectClaims: ["subjectIdentifier"],
        },
      },
    ] satisfies Partial<ClientSnapshotValue>[]) {
      await f.setClient((value) => ({ ...value, ...change }));
      const denied = await f.me(issued.access_token);
      expect(denied.status).toBe("status" in change ? 503 : 401);
      if ("status" in change) {
        expect(denied.headers.get("WWW-Authenticate")).toBeNull();
        expect(denied.headers.get("Retry-After")).toBe("3");
      }
      expect(await denied.json()).toMatchObject({
        error: "status" in change ? "temporarily_unavailable" : "invalid_token",
      });
      await f.setClient(() => original!);
      expect((await f.me(issued.access_token)).status).toBe(200);
    }
    await f.operations.run(async (operation) => {
      const session = f.kernel.forOperation(operation);
      const root = await session.resolveUserSession(f.cookies.get("global_session")!);
      if (root.status !== "resolved") throw new Error("Missing root");
      await session.openClientSession(root.value, { clientId: f.clientId, protocol: "custom_sso" });
    });
    expect((await f.me(issued.access_token)).status).toBe(200);
    expect((await revokeClient(f.scope.db, issued.record.clientSessionId)).clientSessionsTerminated).toBe(1);
    const replacement = await f.issue();
    expect(replacement.record.clientSessionId).not.toBe(issued.record.clientSessionId);
    expect((await f.me(issued.access_token)).status).toBe(401);
    expect((await f.me(replacement.access_token)).status).toBe(200);
  } finally {
    await f.close();
  }
});

for (const failure of ["clientFailure", "factFailure", "permission"] as const) {
  test(`UserInfo ${failure} remains transient and preserves reusable Token`, async () => {
    const f = await userInfoFixture(redisHarness());
    try {
      const issued = await f.issue("openid profile");
      if (failure === "permission") await f.scope.setPermission(f.subjectIdentifier, "unknown");
      else f.state[failure] = true;
      const response = await f.me(issued.access_token);
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: "temporarily_unavailable" });
      expect(response.headers.get("Retry-After")).toBe("3");
      if (failure === "permission") await f.scope.setPermission(f.subjectIdentifier, "enabled");
      else f.state[failure] = false;
      expect((await f.me(issued.access_token)).status).toBe(200);
    } finally {
      await f.close();
    }
  });
}

test("UserInfo preserves an observed in-flight request and rejects next request after account disable", async () => {
  let entered!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = await userInfoFixture(redisHarness(), {
    subjectFacts: {
      async read(subject) {
        entered();
        await gate;
        return {
          subjectIdentifier: subject,
          sourceVersion: "1",
          profile: { username: "old", name: "已发布", phone: null },
          employments: [],
        };
      },
    },
  });
  try {
    const issued = await f.issue("openid iam:authorization");
    const response = f.me(issued.access_token);
    await ready;
    await f.scope.setPermission(f.subjectIdentifier, "disabled");
    release();
    expect((await response).status).toBe(200);
    expect((await f.me(issued.access_token)).status).toBe(401);
    await f.scope.setPermission(f.subjectIdentifier, "enabled");
    await f.scope.bumpVersion(f.subjectIdentifier);
    expect((await f.me(issued.access_token)).status).toBe(401);
  } finally {
    release();
    await f.close();
  }
});

test("UserInfo selects user attributes independently of profile and ID Tokens", async () => {
  const f = await userInfoFixture(redisHarness(), {
    subjectFacts: {
      async read(subjectIdentifier) {
        return {
          subjectIdentifier,
          sourceVersion: "1",
          profile: { username: "published", name: "已发布", phone: null, customAttributes: { remote: false } },
          employments: [],
        };
      },
    },
  });
  try {
    const profile = { preferred_username: "published", name: "已发布" };
    const attributes = { "iam:custom_attributes": { remote: false } };
    for (const [scope, expected] of [
      ["openid profile", profile],
      ["openid iam:custom_attributes", attributes],
      ["openid profile iam:custom_attributes", { ...profile, ...attributes }],
    ] as const) {
      const issued = await f.issue(scope);
      expect(issued.scope).toBe(scope);
      const [, payload] = issued.id_token.split(".");
      if (!payload) throw new Error("Missing ID Token payload");
      const idToken = JSON.parse(Buffer.from(payload, "base64url").toString());
      expect(idToken).not.toHaveProperty("iam:custom_attributes");
      const response = await f.me(issued.access_token);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ sub: f.subjectIdentifier, ...expected });
    }
  } finally {
    await f.close();
  }
});

test("UserInfo maps published employment wire and isolates two Clients authorization", async () => {
  const other = `other-${randomUUID()}`;
  let first = "";
  const f = await userInfoFixture(redisHarness(), {
    subjectFacts: {
      async read(subject): Promise<SubjectFactsSnapshot> {
        return {
          subjectIdentifier: subject,
          sourceVersion: "1",
          profile: { username: "old", name: "已发布角色", phone: null },
          employments: [
            {
              isPrimary: true,
              organization: {
                code: "org",
                name: "组织",
                type: OrganizationType.Department,
                path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
              },
              position: { code: "position", name: "岗位" },
              responsibilities: [
                {
                  type: { code: "head", name: "负责人" },
                  targetOrganization: {
                    code: "org",
                    name: "组织",
                    type: OrganizationType.Department,
                    path: [
                      { code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 },
                    ],
                  },
                },
              ],
              clientRoles: { [`c:${first}`]: ["a"], [`c:${other}`]: ["b"] },
              globalRoles: [],
            },
          ],
        };
      },
    },
  });
  try {
    first = f.clientId;
    f.addClient(other);
    for (const [client, role] of [
      [first, "a"],
      [other, "b"],
    ]) {
      const issued = await f.issue("openid iam:employments iam:authorization", client);
      const value = await (await f.me(issued.access_token)).json();
      expect(value["iam:authorization"]).toEqual({
        employments: [
          {
            isPrimary: true,
            organization: {
              code: "org",
              name: "组织",
              type: OrganizationType.Department,
              path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
            },
            position: { code: "position", name: "岗位" },
            roles: [role],
          },
        ],
        roles: [role],
      });
      expect(value["iam:employments"]).toEqual([
        {
          isPrimary: true,
          organization: {
            code: "org",
            name: "组织",
            type: OrganizationType.Department,
            path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
          },
          position: { code: "position", name: "岗位" },
          responsibilities: [
            {
              type: { code: "head", name: "负责人" },
              targetOrganization: {
                code: "org",
                name: "组织",
                type: OrganizationType.Department,
                path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
              },
            },
          ],
        },
      ]);
    }
  } finally {
    await f.close();
  }
});

const getDatabase = useDrizzlePostgresTestHarness();

test("OIDC and Custom SSO admit and disclose distinct roles from the same published v2 row", async () => {
  const resources = createTestResourceCleanupStack();
  const close = redisHarness().registerStopExecutor(resources.close);
  try {
    const { db } = getDatabase();
    const scope = await redisHarness().openScope("directory-v2-protocols", ["facts"]);
    resources.registerCleanup(scope.close);
    const subjectFacts = createSubjectFactsReader({
      db,
      cache: createSubjectFactsRedisCache(scope.clients.facts),
    });
    const admission = createApplicationAdmissionEvaluator(db);
    const oidc = await userInfoFixture(redisHarness(), { subjectFacts, authorization: { admission } });
    resources.registerCleanup(oidc.close);
    const clientCode = "directory-custom-sso";
    const custom = await customSsoFixture(redisHarness(), {
      subjectFacts,
      admission,
      businessClientCode: clientCode,
      subjectIdentifier: oidc.subjectIdentifier,
    });
    resources.registerCleanup(custom.close);
    const { userId, sourceVersion } = await seedUserDocumentV2(db, {
      subjectIdentifier: oidc.subjectIdentifier,
      clientCodes: [oidc.clientId, clientCode, "__proto__"],
    });
    await publishUserDocument(db, userId, sourceVersion);
    const filter = (role: string) => ({
      exists: {
        path: "employments",
        where: {
          and: [
            { field: "roles", op: "containsAll", value: [role, "global:reader"] },
            {
              exists: {
                path: "responsibilities",
                where: { field: "targetOrganization.code", op: "eq", value: "TARGET-A" },
              },
            },
          ],
        },
      },
    });
    await oidc.setClient((client) => ({ ...client, admissionEnabled: true, admissionFilter: filter("role-1") }));
    const issued = await oidc.issue("openid profile iam:custom_attributes iam:employments iam:authorization");
    const userInfo = await oidc.me(issued.access_token);
    expect(userInfo.status).toBe(200);
    expect(await userInfo.json()).toMatchObject({
      sub: oidc.subjectIdentifier,
      "iam:custom_attributes": { remote: false },
      "iam:authorization": { roles: ["global:reader", "role-1", "role-secondary"] },
    });
    const idClaims = JSON.parse(Buffer.from(issued.id_token.split(".")[1]!, "base64url").toString());
    expect(idClaims).not.toHaveProperty("iam:custom_attributes");

    const client = custom.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom SSO Client");
    custom.setClient({
      ...client,
      admissionEnabled: true,
      admissionFilter: filter("role-2"),
      ssoConfig: {
        ...client.ssoConfig,
        subjectClaims: [
          SubjectClaim.SubjectIdentifier,
          SubjectClaim.ProfileName,
          SubjectClaim.ProfileCustomAttributes,
          SubjectClaim.ProfileEmployments,
          SubjectClaim.IamAuthorization,
        ],
      },
    });
    const root = await custom.login();
    const redirect = "https://app.example/callback";
    const authorization = await custom.app.request(
      `/sso/authorize?${new URLSearchParams({ client: clientCode, redirectUrl: redirect })}`,
      { headers: { Cookie: `global_session=${root}` } },
    );
    expect(authorization.status).toBe(302);
    const code = new URL(authorization.headers.get("Location")!).searchParams.get("code");
    if (!code) throw new Error("Expected Custom SSO Code");
    const exchange = await custom.app.request("/sso/token", {
      method: "POST",
      headers: {
        "X-Forwarded-For": "192.0.2.10",
        Authorization: `Basic ${Buffer.from(`${clientCode}:business-secret`).toString("base64")}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ code, redirect_uri: redirect }),
    });
    expect(exchange.status).toBe(200);
    const { data } = await exchange.json();
    expect(data.subject).toMatchObject({
      subjectIdentifier: oidc.subjectIdentifier,
      profile: { customAttributes: { remote: false } },
      authorization: { roles: ["global:reader", "role-2"] },
    });
    const forwardAuth = await custom.app.request("/sso/authz", {
      headers: { Client: clientCode, Authorization: data.sid, "X-Forwarded-Uri": "/home" },
    });
    expect(forwardAuth.status).toBe(200);
    const projected = JSON.parse(Buffer.from(forwardAuth.headers.get("X-User-Info")!, "base64").toString());
    expect(projected).toEqual({ version: 1, subjectIdentifier: oidc.subjectIdentifier, name: "Split User" });
  } finally {
    await close();
  }
});
