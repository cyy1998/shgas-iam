import { beforeEach, expect, test } from "bun:test";
import { publishUserDocument } from "@backend/documents/core/testing";
import {
  createDocumentFactsCacheRecord,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
} from "@backend/documents/core/user/subject-facts";
import {
  ClientSnapshotUnavailableError,
  type ClientSnapshotValue,
  createClientSnapshotRuntime,
} from "@backend/identity/client-snapshot";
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
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedDefaultOrganizationResponsibilityTypes, seedUser } from "@backend/platform/db/testing/seed";
import {
  ClientSsoProtocol,
  ClientStatus,
  OidcClientType,
  OidcScope,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
  SubjectClaim,
} from "@iam/contracts-core";
import { CustomSsoSubjectProjectionSchema } from "@iam/contracts-core/custom-sso-wire";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { businessFixture, customSsoFixture as fixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

const getDatabase = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  await seedDefaultOrganizationResponsibilityTypes(getDatabase().db);
});

test("logout checks Custom SSO and OIDC registrations in Enable and Maintenance before altering the session", async () => {
  const { db } = getDatabase();
  const custom = {
    protocol: ClientSsoProtocol.CustomSso,
    callbackEndpoints: ["https://business.example/callback"],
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
  for (const client of [
    { ...defaults, clientCode: "business", clientName: "Business", ssoConfig: custom },
    { ...defaults, clientCode: "oidc", clientName: "OIDC", ssoConfig: oidc },
    {
      ...defaults,
      clientCode: "maintenance",
      clientName: "Maintenance",
      status: ClientStatus.Maintenance,
      ssoConfig: { ...custom, validRedirectUrls: ["https://maintenance.example/logout"] },
    },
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
  ]) {
    await seedClient(db, client);
  }
  const snapshots = createClientSnapshotRuntime({
    db,
    redis: {
      async get() {
        return null;
      },
      async set() {},
      async del() {},
    },
  });
  let unavailable: "registry" | "snapshot" | undefined;
  const f = await fixture(redisHarness(), {
    async listEnabledSsoRedirectTargets() {
      if (unavailable === "registry") throw new Error("Database unavailable");
      return await snapshots.listEnabledSsoRedirectTargets();
    },
    clients: {
      async acquire(code) {
        if (unavailable === "snapshot") throw new ClientSnapshotUnavailableError();
        return await snapshots.client.acquire(code);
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
      ["https://maintenance.example/logout", "maintenance"],
      ["https://maintenance.example/logout", undefined],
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
      type: { code: "head", name: "负责人" },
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
  const close = redisHarness().registerStopExecutor(resources.close);
  try {
    const scope = await redisHarness().openScope("custom-sso-published-facts", ["facts"]);
    resources.registerCleanup(scope.close);
    const redis = scope.clients.facts;
    const cache = createSubjectFactsRedisCache(redis);
    const { db } = getDatabase();
    const reader = createSubjectFactsReader({ db, cache });
    const f = await businessFixture(redisHarness(), { subjectFacts: reader });
    resources.registerCleanup(f.close);
    await seedUser(db, {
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
      typeCode: "head",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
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
      await cache.write(createDocumentFactsCacheRecord(document));
    }
    await publish("1");
    const client = f.getClient();
    if (client.ssoConfig?.protocol !== ClientSsoProtocol.CustomSso) throw new Error("Expected Custom Client");
    f.setClient({
      ...client,
      ssoConfig: {
        ...client.ssoConfig,
        subjectClaims: [
          SubjectClaim.SubjectIdentifier,
          SubjectClaim.ProfileCustomAttributes,
          SubjectClaim.ProfileEmployments,
          SubjectClaim.IamAuthorization,
        ],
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
    const identity = { version: 5, subjectIdentifier: f.subjectIdentifier };
    for (const [subjectClaims, subject] of [
      [
        [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileEmployments],
        {
          ...identity,
          profile: { employments: expected.profile.employments },
        },
      ],
      [
        [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileCustomAttributes],
        {
          ...identity,
          profile: { customAttributes: { remote: false } },
        },
      ],
      [[SubjectClaim.SubjectIdentifier], identity],
    ] as const) {
      f.setClient({
        ...client,
        ssoConfig: { ...client.ssoConfig, subjectClaims: [...subjectClaims] },
      });
      const info = await f.use(data.sid);
      expect(info.status).toBe(200);
      expect((await info.json()).data).toEqual(subject);
      const root = await f.use(f.root, "iam");
      expect(root.status).toBe(200);
      expect((await root.json()).data).toEqual(subject);
    }
    const currentToken = await f.codes.inspectToken(data.sid);
    expect(currentToken?.record).toEqual(originalToken.record);
  } catch (failure) {
    await resources.cleanupAfterFailure(failure);
  }
  await close();
});
