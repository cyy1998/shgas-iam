import { beforeEach, expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { publishUserDocument } from "@backend/documents/core/testing";
import {
  createDocumentFactsCacheRecord,
  createSubjectFactsReader,
  createSubjectFactsRedisCache,
  DocumentFactsCacheRecordSchema,
} from "@backend/documents/core/user/subject-facts";
import { relations } from "@backend/platform/db/relations";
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
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedDefaultOrganizationResponsibilityTypes } from "@backend/platform/db/testing/seed";
import {
  OidcScope,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleKind,
  RoleType,
} from "@iam/contracts-core";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { userInfoFixture, useSsoRedis } from "../support/sso-testkit";

const redisHarness = useSsoRedis();

const getDatabase = useDrizzlePostgresTestHarness();
beforeEach(async () => {
  await seedDefaultOrganizationResponsibilityTypes(getDatabase().db);
});

test("UserInfo HTTP uses real published Facts cache, canonical PostgreSQL fallback and transient I/O boundaries", async () => {
  const resources = createTestResourceCleanupStack();
  const close = redisHarness().registerStopExecutor(resources.close);
  try {
    const pg = getDatabase();
    const scope = await redisHarness().openScope("oidc-userinfo", ["reader", "cleanup"]);
    resources.registerCleanup(scope.close);
    const { reader: redis, cleanup } = scope.clients;
    const ownedKeys = new Set<string>();
    const cache = createSubjectFactsRedisCache({
      async get(key) {
        ownedKeys.add(key);
        return await redis.get(key);
      },
      setex: (key, seconds, value) => redis.setex(key, seconds, value),
      del: (key) => redis.del(key),
    });
    const queries: string[] = [];
    const reader = createSubjectFactsReader({
      db: drizzle({
        client: pg.sql,
        relations,
        logger: {
          logQuery(query) {
            queries.push(query);
          },
        },
      }),
      cache,
    });
    const f = await userInfoFixture(redisHarness(), { subjectFacts: reader });
    resources.registerCleanup(() => f.close());
    const otherClientCode = "other-app";
    f.addClient(otherClientCode);
    const [user] = await pg.db
      .insert(users)
      .values({
        subjectIdentifier: f.subjectIdentifier,
        username: "published",
        name: "已发布旧资料",
        customAttributes: { worksite: "field" },
      })
      .returning({ id: users.id });
    const [organization] = await pg.db
      .insert(organizations)
      .values({
        orgCode: "org",
        orgName: "组织",
        orgType: OrganizationType.Department,
        level: OrganizationLevel.One,
        path: "org",
        customAttributes: { cost_center: "CC01" },
      })
      .returning({ id: organizations.id });
    const [position, secondaryPosition] = await pg.db
      .insert(positions)
      .values([
        { posCode: "position", posName: "岗位", customAttributes: { grade: 0 } },
        { posCode: "secondary", posName: "副岗" },
      ])
      .returning({ id: positions.id });
    const [client, otherClient] = await pg.db
      .insert(clients)
      .values([
        { clientCode: f.clientId, clientName: "UserInfo", clientSecret: "test-only", extAttributes: {} },
        { clientCode: otherClientCode, clientName: "Other app", clientSecret: "other-test-only", extAttributes: {} },
      ])
      .returning({ id: clients.id });
    if (!user || !organization || !position || !secondaryPosition || !client || !otherClient)
      throw new Error("UserInfo source fixture is missing");
    await pg.db
      .insert(organizationClosures)
      .values({ ancestorId: organization.id, descendantId: organization.id, depth: 0 });
    const [employment] = await pg.db
      .insert(employments)
      .values([
        { userId: user.id, orgId: organization.id, posId: position.id, isPrimary: true },
        { userId: user.id, orgId: organization.id, posId: secondaryPosition.id, isPrimary: false },
      ])
      .returning({ id: employments.id });
    const [role] = await pg.db
      .insert(roles)
      .values({
        roleCode: "published-role",
        roleName: "Published Role",
        clientId: client.id,
      })
      .returning({ id: roles.id });
    if (!employment || !role) throw new Error("UserInfo role fixture is missing");
    await pg.db.insert(organizationResponsibilityAssignments).values({
      employmentId: employment.id,
      targetOrganizationId: organization.id,
      typeCode: "head",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
      status: OrganizationResponsibilityAssignmentStatus.Enable,
      startTime: new Date("2026-01-01T00:00:00Z"),
    });
    await pg.db
      .insert(roleAssignments)
      .values({ roleId: role.id, targetType: RoleAssignmentTargetType.Employment, targetId: employment.id });
    await pg.db.insert(customAttributeDefinitions).values([
      {
        entityType: "user",
        code: "worksite",
        valueType: "single_select",
        displayName: "办公地点",
        options: [
          { code: "field", displayName: "现场", enabled: true },
          { code: "office", displayName: "办公室", enabled: true },
        ],
      },
      { entityType: "organization", code: "cost_center", valueType: "text", displayName: "成本中心" },
      { entityType: "position", code: "grade", valueType: "number", displayName: "职级" },
    ]);
    await publishUserDocument(pg.db, user.id);
    const issued = await f.issue("openid profile iam:custom_attributes iam:employments iam:authorization");
    const otherIssued = await f.issue("openid iam:authorization", otherClientCode);
    const first = await f.me(issued.access_token);
    expect(first.status).toBe(200);
    const firstPayload = await first.json();
    expect(firstPayload).toMatchObject({
      sub: f.subjectIdentifier,
      name: "已发布旧资料",
      "iam:custom_attributes": { worksite: "field" },
      "iam:authorization": {
        roles: ["published-role"],
        employments: [
          { position: { code: "position" }, roles: ["published-role"] },
          { position: { code: "secondary" }, roles: [] },
        ],
      },
    });
    expect(firstPayload["iam:employments"][0].organization).toEqual({
      code: "org",
      name: "组织",
      type: OrganizationType.Department,
      customAttributes: { cost_center: "CC01" },
      path: [{ code: "org", name: "组织", type: OrganizationType.Department, level: 1, distanceToTarget: 0 }],
    });
    expect(firstPayload["iam:employments"][0].position).toEqual({
      code: "position",
      name: "岗位",
      customAttributes: { grade: 0 },
    });
    const responsibilityTarget = firstPayload["iam:employments"][0].responsibilities[0].targetOrganization;
    expect(responsibilityTarget.code).toBe("org");
    expect(responsibilityTarget.customAttributes).toEqual({ cost_center: "CC01" });
    const employmentsOnly = await f.issue("openid iam:employments");
    expect(await (await f.me(employmentsOnly.access_token)).json()).toEqual({
      sub: f.subjectIdentifier,
      "iam:employments": firstPayload["iam:employments"],
    });
    const serializedFacts = await cache.read(f.subjectIdentifier);
    const publishedFacts = DocumentFactsCacheRecordSchema.parse(JSON.parse(serializedFacts ?? "null"));
    expect(publishedFacts).toMatchObject({
      kind: "document",
      facts: {
        employments: [
          { responsibilities: [{ targetOrganization: { code: "org", customAttributes: { cost_center: "CC01" } } }] },
          { responsibilities: [] },
        ],
      },
    });
    expect(firstPayload["iam:employments"][1].position).not.toHaveProperty("customAttributes");
    const authorizedEmployment = firstPayload["iam:authorization"].employments[0];
    expect(authorizedEmployment.organization).not.toHaveProperty("customAttributes");
    expect(authorizedEmployment.position).not.toHaveProperty("customAttributes");
    expect(queries).toHaveLength(1);
    queries.length = 0;
    await pg.db
      .update(users)
      .set({ name: "较新发布资料", customAttributes: { worksite: "office" } })
      .where(eq(users.id, user.id));
    await pg.db
      .update(customAttributeDefinitions)
      .set({ enabled: false })
      .where(eq(customAttributeDefinitions.code, "grade"));
    await pg.db.delete(roleAssignments).where(eq(roleAssignments.roleId, role.id));
    const [nextRole, otherRole, bridge, reviewer, shared] = await pg.db
      .insert(roles)
      .values([
        { roleCode: "app-role", roleName: "Current App Role", clientId: client.id },
        { roleCode: "other-role", roleName: "Other App Role", clientId: otherClient.id, roleKind: RoleKind.Composite },
        {
          roleCode: "other-bridge",
          roleName: "Other App Bridge",
          clientId: otherClient.id,
          roleKind: RoleKind.Composite,
        },
        { roleCode: "global:reviewer", roleName: "Reviewer", roleType: RoleType.Global },
        { roleCode: "global:shared", roleName: "Shared Role", roleType: RoleType.Global },
      ])
      .returning({ id: roles.id });
    if (!nextRole || !otherRole || !bridge || !reviewer || !shared)
      throw new Error("UserInfo updated roles are missing");
    await pg.db.insert(roleInclusions).values([
      { containerRoleId: otherRole.id, memberRoleId: bridge.id },
      { containerRoleId: bridge.id, memberRoleId: nextRole.id },
      { containerRoleId: bridge.id, memberRoleId: reviewer.id },
    ]);
    await pg.db.insert(roleAssignments).values([
      { roleId: otherRole.id, targetType: RoleAssignmentTargetType.Employment, targetId: employment.id },
      { roleId: shared.id, targetType: RoleAssignmentTargetType.Organization, targetId: organization.id },
    ]);
    const published = await publishUserDocument(pg.db, user.id, "2");
    const warm = await f.me(issued.access_token);
    const warmPayload = await warm.json();
    expect(warmPayload).toMatchObject({
      name: "已发布旧资料",
      "iam:custom_attributes": { worksite: "field" },
      "iam:authorization": { roles: ["published-role"] },
    });
    expect(warmPayload["iam:employments"][0].position.customAttributes).toEqual({ grade: 0 });
    expect(queries).toHaveLength(0);
    expect(ownedKeys.size).toBe(1);
    const updated = {
      name: "较新发布资料",
      "iam:custom_attributes": { worksite: "office" },
      "iam:authorization": {
        roles: ["app-role", "global:reviewer", "global:shared"],
        employments: [
          { position: { code: "position" }, roles: ["app-role", "global:reviewer", "global:shared"] },
          { position: { code: "secondary" }, roles: ["global:shared"] },
        ],
      },
    };
    await cache.write(createDocumentFactsCacheRecord(published));
    const refreshed = await f.me(issued.access_token);
    expect(refreshed.status).toBe(200);
    const refreshedPayload = await refreshed.json();
    expect(refreshedPayload).toMatchObject(updated);
    expect(refreshedPayload["iam:employments"][0].position).not.toHaveProperty("customAttributes");
    const otherInfo = await f.me(otherIssued.access_token);
    expect(otherInfo.status).toBe(200);
    expect(await otherInfo.json()).toEqual({
      sub: f.subjectIdentifier,
      "iam:authorization": {
        roles: ["global:reviewer", "global:shared", "other-bridge", "other-role"],
        employments: [
          expect.objectContaining({
            position: expect.objectContaining({ code: "position" }),
            roles: ["global:reviewer", "global:shared", "other-bridge", "other-role"],
          }),
          expect.objectContaining({
            position: expect.objectContaining({ code: "secondary" }),
            roles: ["global:shared"],
          }),
        ],
      },
    });
    expect(queries).toHaveLength(0);

    const freshToken = await f.issue("openid profile iam:authorization");
    expect(freshToken.access_token).toMatch(/^oa_[\w-]{43}$/u);
    expect(freshToken).not.toHaveProperty("iam:authorization");
    expect(freshToken).not.toHaveProperty("roles");
    const claims = JSON.parse(Buffer.from(freshToken.id_token.split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ sub: f.subjectIdentifier, name: "较新发布资料" });
    expect(claims).not.toHaveProperty("iam:authorization");
    expect(claims).not.toHaveProperty("iam:custom_attributes");
    expect(claims).not.toHaveProperty("roles");
    const profileToken = await f.issue("openid profile");
    expect(await (await f.me(profileToken.access_token)).json()).toEqual({
      sub: f.subjectIdentifier,
      preferred_username: "published",
      name: "较新发布资料",
    });

    await f.scopes([OidcScope.OpenId]);
    const retained = await f.me(issued.access_token);
    expect(retained.status).toBe(200);
    expect(await retained.json()).toMatchObject(updated);
    const narrowedToken = await f.issue("openid profile iam:custom_attributes iam:employments iam:authorization");
    const trimmed = await f.me(narrowedToken.access_token);
    expect(trimmed.status).toBe(200);
    expect(await trimmed.json()).toEqual({ sub: f.subjectIdentifier });
    await f.scopes([OidcScope.OpenId, OidcScope.Profile, OidcScope.IamAuthorization]);
    const key = [...ownedKeys][0]!;
    await cleanup.set(key, "{broken");
    const repaired = await f.me(issued.access_token);
    expect(repaired.status).toBe(200);
    expect(await repaired.json()).toMatchObject(updated);
    expect(queries).toHaveLength(1);
    queries.length = 0;

    await pg.db
      .update(customAttributeDefinitions)
      .set({ enabled: false })
      .where(eq(customAttributeDefinitions.code, "worksite"));
    const withoutUserAttributes = await publishUserDocument(pg.db, user.id, "3");
    await cache.write(createDocumentFactsCacheRecord(withoutUserAttributes));
    const withoutAttributes = await f.me(issued.access_token);
    expect(withoutAttributes.status).toBe(200);
    expect(await withoutAttributes.json()).not.toHaveProperty("iam:custom_attributes");

    await cleanup.del(key);
    await pg.sql`UPDATE user_document SET role_keys = ARRAY['drift'] WHERE user_id = ${user.id}`;
    const corrupt = await f.me(issued.access_token);
    expect(corrupt.status).toBe(503);
    expect(await corrupt.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(queries).toHaveLength(1);
    await pg.sql`DELETE FROM user_document WHERE user_id = ${user.id}`;
    const missing = await f.me(issued.access_token);
    expect(missing.status).toBe(503);
    expect(await missing.json()).toMatchObject({ error: "temporarily_unavailable" });
    queries.length = 0;
    redis.disconnect();
    const redisFailure = await f.me(issued.access_token);
    expect(redisFailure.status).toBe(503);
    expect(queries).toHaveLength(1);
    await redis.connect();
    await pg.sql.end();
    const pgFailure = await f.me(issued.access_token);
    expect(pgFailure.status).toBe(503);
    expect(await pgFailure.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(await f.oidcState.readToken(issued.access_token)).not.toBeNull();
  } catch (failure) {
    await resources.cleanupAfterFailure(failure);
  }
  await close();
});
