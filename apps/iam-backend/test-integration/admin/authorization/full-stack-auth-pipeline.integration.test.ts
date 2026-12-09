import { describe, expect, test } from "bun:test";
import { createSystemConfigCacheInvalidation } from "@backend/directory/system-config/runtime";
import { employments, organizationClosures, organizations, roles } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { readAdminResult, requestAdminMutation, requestAdminQuery } from "@backend/surfaces/admin/testing/admin-rpc";
import { CommonErrorCode, EmploymentStatus, RoleAssignmentTargetType, RoleStatus, UserType } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { setSystemConfigSection } from "../../directory/system-config/fixtures";
import { createTestHrScopeResolver, grantAdminRole, useFullStackAdminHarness } from "../support/admin-harness";

describe("Admin API authentication and request-time scope", () => {
  const start = useFullStackAdminHarness();

  test("authenticates real sessions and applies the current role carrier scope over tRPC", async () => {
    const { app, db, signIn } = await start();
    const root = await seedOrganization(db, { orgCode: "hr-root" });
    const child = await seedOrganization(db, { orgCode: "hr-child", parentId: root.id });
    const other = await seedOrganization(db, { orgCode: "other-root" });
    const hr = await seedUser(db);
    const admin = await seedUser(db);
    const ordinary = await seedUser(db);
    const carrier = await grantAdminRole(db, hr.id, child.id, "iam:hr-admin");
    await grantAdminRole(db, admin.id, other.id, "iam:admin");
    const [hrHeaders, adminHeaders, ordinaryHeaders] = await Promise.all([signIn(hr), signIn(admin), signIn(ordinary)]);

    const rpc = (orgCode: string, headers: Record<string, string>) =>
      requestAdminQuery(app, "admin.organization.detail", { orgCode }, headers);

    const ready = await app.request("/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({ status: "ok" });

    expect((await rpc(child.orgCode, {})).status).toBe(403);
    expect((await rpc(child.orgCode, { ...hrHeaders, Client: "other-client" })).status).toBe(403);
    expect((await rpc(child.orgCode, { Client: "iam-admin" })).status).toBe(401);
    expect((await rpc(child.orgCode, { ...hrHeaders, Cookie: "global_session=invalid" })).status).toBe(401);
    const denied = await rpc(child.orgCode, ordinaryHeaders);
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ error: { data: { serviceCode: CommonErrorCode.Forbidden } } });

    const inScope = await rpc(child.orgCode, hrHeaders);
    expect(inScope.status).toBe(200);
    expect(await inScope.json()).toMatchObject({ result: { data: { orgCode: child.orgCode } } });
    const hidden = await rpc(other.orgCode, hrHeaders);
    expect(hidden.status).toBe(404);
    expect(await hidden.json()).toMatchObject({ error: { data: { code: "NOT_FOUND" } } });
    const full = await rpc(other.orgCode, adminHeaders);
    expect(full.status).toBe(200);
    expect(await full.json()).toMatchObject({ result: { data: { orgCode: other.orgCode } } });

    const sessions = await app.request("/rpc/admin.sessionManagement.listSessions?input=%7B%7D", {
      headers: adminHeaders,
    });
    expect(sessions.status).toBe(200);
    expect(await sessions.json()).toMatchObject({ result: { data: { allowedActions: { revoke: true } } } });
    expect(
      (await app.request("/rpc/admin.sessionManagement.listSessions?input=%7B%7D", { headers: hrHeaders })).status,
    ).toBe(403);

    await db.update(employments).set({ status: EmploymentStatus.Pause }).where(eq(employments.id, carrier.id));
    expect((await rpc(child.orgCode, hrHeaders)).status).toBe(403);
  });

  test("the running Admin API honors a new generated password length", async () => {
    const { app, db, redis, signIn } = await start();
    const org = await seedOrganization(db);
    const admin = await seedUser(db);
    const target = await seedUser(db);
    await grantAdminRole(db, admin.id, org.id, "iam:admin");
    const headers = await signIn(admin);
    const configuration = createSystemConfigCacheInvalidation({ redis });
    const generate = () => requestAdminQuery(app, "admin.user.generatePassword", undefined, headers);

    await setSystemConfigSection(db, "account_policy", { generatedPasswordLength: 10 });
    const first = await generate();
    expect(first.status).toBe(200);
    expect(await readAdminResult(first)).toHaveLength(10);

    await setSystemConfigSection(db, "account_policy", { generatedPasswordLength: 16 });
    await configuration.invalidateSection("account_policy");
    const second = await generate();
    expect(second.status).toBe(200);
    expect(await readAdminResult(second)).toHaveLength(16);

    const created = await requestAdminMutation(
      app,
      "admin.user.create",
      {
        username: "dynamic-password-user",
        name: "New User",
        userType: UserType.Formal,
      },
      headers,
    );
    expect(created.status).toBe(200);
    expect(await readAdminResult(created)).toMatchObject({
      changed: true,
      result: { generatedPassword: expect.stringMatching(/^.{16}$/u) },
    });

    const reset = await requestAdminMutation(app, "admin.user.resetPassword", { username: target.username }, headers);
    expect(reset.status).toBe(200);
    expect(await readAdminResult(reset)).toMatchObject({
      changed: true,
      result: expect.stringMatching(/^.{16}$/u),
    });
  });
});

test("the HR resolver unions role carriers and fails closed for a broken carrier", async () => {
  const { db, close } = await createDrizzlePostgresTestHarness();
  try {
    const [rootA, rootB, rootC, unrelated] = await Promise.all([
      seedOrganization(db),
      seedOrganization(db),
      seedOrganization(db),
      seedOrganization(db),
    ]);
    const employee = await seedUser(db);
    const branch = await seedOrganization(db, { parentId: rootA.id });
    const leaf = await seedOrganization(db, { parentId: branch.id });
    const carrier = await grantAdminRole(db, employee.id, leaf.id, "iam:hr-admin");
    const role = await db.query.roles.findFirst({ where: { roleCode: "iam:hr-admin" } });
    if (!role) throw new Error("Missing HR role");

    for (const root of [rootB, rootC, unrelated]) {
      const position = await seedPosition(db);
      await seedEmployment(db, {
        userId: employee.id,
        orgId: root.id,
        posId: position.id,
        status: EmploymentStatus.Enable,
      });
      if (root === rootB)
        await seedRoleAssignment(db, {
          roleId: role.id,
          targetType: RoleAssignmentTargetType.Position,
          targetId: position.id,
        });
      if (root === rootC)
        await seedRoleAssignment(db, {
          roleId: role.id,
          targetType: RoleAssignmentTargetType.Organization,
          targetId: root.id,
          includeDescendants: true,
        });
    }
    const resolver = createTestHrScopeResolver(db);
    await db.update(employments).set({ endTime: "2001-01-01" }).where(eq(employments.id, carrier.id));
    const initial = await resolver.resolveForActor(employee.id);
    expect(initial?.rootOrganizationIds).toEqual([rootA.id, rootB.id, rootC.id].sort((a, b) => a - b));
    expect(initial?.organizationIds).toEqual([rootA.id, rootB.id, rootC.id, branch.id, leaf.id].sort((a, b) => a - b));

    await db.update(employments).set({ status: EmploymentStatus.Pending }).where(eq(employments.id, carrier.id));
    expect((await resolver.resolveForActor(employee.id))?.rootOrganizationIds).toEqual(
      [rootB.id, rootC.id].sort((a, b) => a - b),
    );
    await db.update(employments).set({ status: EmploymentStatus.Enable }).where(eq(employments.id, carrier.id));

    const otherClient = await seedClient(db);
    await db.update(roles).set({ clientId: otherClient.id }).where(eq(roles.id, role.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(roles).set({ clientId: role.clientId }).where(eq(roles.id, role.id));
    await db.update(roles).set({ status: RoleStatus.Disable }).where(eq(roles.id, role.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(roles).set({ status: RoleStatus.Enable }).where(eq(roles.id, role.id));

    await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, leaf.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
    await db.update(organizations).set({ isDelete: false }).where(eq(organizations.id, leaf.id));
    await db.delete(organizationClosures).where(eq(organizationClosures.descendantId, leaf.id));
    expect(await resolver.resolveForActor(employee.id)).toBeNull();
  } finally {
    await close();
  }
});
