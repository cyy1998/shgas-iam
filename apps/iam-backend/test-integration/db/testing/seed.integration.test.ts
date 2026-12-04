import { expect, test } from "bun:test";
import {
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roles,
  users,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  EmploymentStatus,
  OrganizationLevel,
  RoleAssignmentTargetType,
  RoleType,
  UserStatus,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { asc, eq } from "drizzle-orm";

const getHarness = useDrizzlePostgresTestHarness();

test("seeds a directory and authorization fixture with valid defaults and explicit overrides", async () => {
  const { db } = getHarness();
  const { user, position, organization, employment, client, clientRole, globalRole, assignment } = await db.transaction(
    async (tx) => {
      const user = await seedUser(tx, { username: "fixture", name: "Fixture User" });
      const position = await seedPosition(tx);
      const organization = await seedOrganization(tx);
      const employment = await seedEmployment(tx, { userId: user.id, posId: position.id, orgId: organization.id });
      const client = await seedClient(tx, { clientCode: "fixture-client", extAttributes: { country: "CN" } });
      const clientRole = await seedRole(tx, { clientId: client.id });
      const globalRole = await seedRole(tx);
      const assignment = await seedRoleAssignment(tx, {
        roleId: clientRole.id,
        targetId: employment.id,
        targetType: RoleAssignmentTargetType.Employment,
      });
      return { user, position, organization, employment, client, clientRole, globalRole, assignment };
    },
  );

  const [savedUsers, savedPositions, savedEmployments, savedClients, savedRoles, savedAssignments] = await Promise.all([
    db.select().from(users),
    db.select().from(positions),
    db.select().from(employments),
    db.select().from(clients),
    db.select().from(roles).orderBy(asc(roles.id)),
    db.select().from(roleAssignments),
  ]);
  expect(savedUsers).toEqual([
    expect.objectContaining({ id: user.id, username: "fixture", name: "Fixture User", status: UserStatus.Enable }),
  ]);
  expect(savedPositions).toEqual([
    expect.objectContaining({ id: position.id, posCode: position.posCode, posName: position.posCode }),
  ]);
  expect(savedEmployments).toEqual([
    expect.objectContaining({
      id: employment.id,
      userId: user.id,
      posId: position.id,
      orgId: organization.id,
      status: EmploymentStatus.Enable,
    }),
  ]);
  expect(savedClients).toEqual([
    expect.objectContaining({ id: client.id, clientCode: "fixture-client", extAttributes: { country: "CN" } }),
  ]);
  expect(savedRoles).toEqual([
    expect.objectContaining({ id: clientRole.id, clientId: client.id, roleType: RoleType.Client }),
    expect.objectContaining({
      id: globalRole.id,
      clientId: null,
      roleType: RoleType.Global,
      roleCode: expect.stringMatching(/^global:/),
    }),
  ]);
  expect(savedAssignments).toEqual([
    expect.objectContaining({
      id: assignment.id,
      roleId: clientRole.id,
      targetId: employment.id,
      targetType: RoleAssignmentTargetType.Employment,
    }),
  ]);
});

test("writes organization paths, levels and closure rows for a subtree under an existing root", async () => {
  const { db } = getHarness();
  const root = await seedOrganization(db, { orgCode: "root" });
  const tree = await seedOrgTree(db, { orgCode: "branch", children: [{ orgCode: "leaf" }] }, root.id);
  const rows = await db.select().from(organizations).orderBy(asc(organizations.level));
  const [leafNode] = tree.children;
  if (!leafNode) throw new Error("Expected the leaf in the seeded tree");
  const leaf = leafNode.organization;

  expect(rows).toEqual([
    expect.objectContaining({ id: root.id, path: `/${root.id}`, parentId: -1, level: OrganizationLevel.One }),
    expect.objectContaining({
      id: tree.organization.id,
      path: `/${root.id}/${tree.organization.id}`,
      parentId: root.id,
      level: OrganizationLevel.Two,
    }),
    expect.objectContaining({
      id: leaf.id,
      orgCode: "leaf",
      path: `/${root.id}/${tree.organization.id}/${leaf.id}`,
      parentId: tree.organization.id,
      level: OrganizationLevel.Three,
    }),
  ]);
  const closures = await db
    .select({ ancestorId: organizationClosures.ancestorId, depth: organizationClosures.depth })
    .from(organizationClosures)
    .where(eq(organizationClosures.descendantId, leaf.id))
    .orderBy(asc(organizationClosures.depth));
  expect(closures).toEqual([
    { ancestorId: leaf.id, depth: 0 },
    { ancestorId: tree.organization.id, depth: 1 },
    { ancestorId: root.id, depth: 2 },
  ]);
});

test("rolls back organization and closure rows when a descendant cannot be inserted", async () => {
  const { db } = getHarness();
  const failure = await captureRejection(
    seedOrgTree(db, { orgCode: "duplicate", children: [{ orgCode: "duplicate" }] }),
  );
  expect(failure).toHaveProperty("cause.code", "23505");
  const rows = await db.select().from(organizations);
  const closures = await db.select().from(organizationClosures);
  expect(rows).toEqual([]);
  expect(closures).toEqual([]);
});
