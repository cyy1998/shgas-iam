import { describe, expect, test } from "bun:test";
import { CommonErrorCode, EmploymentStatus, RoleAssignmentTargetType, RoleStatus } from "@iam/contracts-core";
import { employments, organizationClosures, organizations, roles } from "@iam/db/schema";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedRoleAssignment,
  seedUser,
} from "@iam/db/testing/seed";
import { eq } from "drizzle-orm";
import { createTestHrScopeResolver, grantAdminRole, useFullStackAdminHarness } from "../support/admin-harness";

describe("Admin API authentication and request-time scope", () => {
  const start = useFullStackAdminHarness();

  test("authenticates real sessions and applies the current role carrier scope on both routes", async () => {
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

    function rpc(orgCode: string, headers: Record<string, string>) {
      const input = new URLSearchParams({ input: JSON.stringify({ orgCode }) });
      return app.request(`/rpc/admin.organization.detail?${input}`, { headers });
    }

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

    expect((await app.request(`/admin/organizations/${child.orgCode}`, { headers: hrHeaders })).status).toBe(200);
    expect((await app.request(`/admin/organizations/${other.orgCode}`, { headers: hrHeaders })).status).toBe(404);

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
    expect((await app.request(`/admin/organizations/${child.orgCode}`, { headers: hrHeaders })).status).toBe(403);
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
