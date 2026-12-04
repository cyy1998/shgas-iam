import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  ClientStatus,
  EmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
} from "@iam/contracts";
import type { DbClient } from "@iam/db";
import { clients, employments, organizations, positions, roleInclusions, roles } from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedUser,
} from "@iam/db/testing/seed";
import { eq, inArray } from "drizzle-orm";
import type { RoleAssignmentResolver } from "../../../src/role-assignment/index.ts";
import { createRoleAssignmentResolver } from "../../../src/role-assignment/index.ts";
import type { PostgresTestHarness } from "../../support/postgres-harness.ts";
import { createPostgresTestHarness } from "../../support/postgres-harness.ts";

let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
  const { db } = harness;
  await seedClient(db, { id: 1, clientCode: "client-one" });
  await seedClient(db, { id: 2, clientCode: "client-two" });
  await seedOrgTree(db, {
    id: 10,
    orgCode: "root",
    children: [{ id: 11, orgCode: "child", children: [{ id: 12, orgCode: "leaf" }] }],
  });
  await seedPosition(db, { id: 20, posCode: "developer" });
  await seedUser(db, { id: 900 });
  await seedEmployment(db, { id: 100, userId: 900, posId: 20, orgId: 12 });
});

function testRoleResolution(name: string, work: (db: DbClient, resolver: RoleAssignmentResolver) => Promise<void>) {
  test(name, () => harness.runInRollback((db) => work(db, createRoleAssignmentResolver(db))));
}

afterAll(async () => {
  await harness?.close();
});

describe("resolveEffectiveRoles", () => {
  testRoleResolution(
    "merges every assignment source for enabled Employment even after its cutoff",
    async (db, resolver) => {
      await db.update(employments).set({ endTime: "2000-01-02" }).where(eq(employments.id, 100));
      await seedUnassignedEmployment(db);
      await db
        .insert(roles)
        .values([
          activeRole({ id: 200, roleCode: "zeta", clientId: 1 }),
          activeRole({ id: 201, roleCode: "alpha", clientId: 1 }),
          activeRole({ id: 202, roleCode: "other-client", clientId: 2 }),
          activeRole({ id: 203, roleCode: "no-inheritance", clientId: 1 }),
          activeRole({ id: 204, roleCode: "direct-only", clientId: 1 }),
          activeRole({ id: 205, roleCode: "inherited-only", clientId: 1 }),
        ]);
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, RoleAssignmentTargetType.Employment, 100),
          assignment(200, RoleAssignmentTargetType.Position, 20),
          assignment(200, RoleAssignmentTargetType.Organization, 10, true),
          assignment(201, RoleAssignmentTargetType.Organization, 12),
          assignment(202, RoleAssignmentTargetType.Position, 20),
          assignment(203, RoleAssignmentTargetType.Organization, 10),
          assignment(204, RoleAssignmentTargetType.Employment, 100),
          assignment(205, RoleAssignmentTargetType.Organization, 10, true),
        ]);

      const result = await resolver.resolveEffectiveRoles({ employmentIds: [100, 100, 105, 999] });

      expect([...result.entries()]).toEqual([
        [
          100,
          [
            { id: 201, roleCode: "alpha" },
            { id: 204, roleCode: "direct-only" },
            { id: 205, roleCode: "inherited-only" },
            { id: 202, roleCode: "other-client" },
            { id: 200, roleCode: "zeta" },
          ],
        ],
        [105, []],
        [999, []],
      ]);
    },
  );

  testRoleResolution(
    "limits Effective Roles to the requested client when clientId is present",
    async (db, resolver) => {
      await db
        .insert(roles)
        .values([
          activeRole({ id: 200, roleCode: "client-one-zeta", clientId: 1 }),
          activeRole({ id: 201, roleCode: "client-one-alpha", clientId: 1 }),
          activeRole({ id: 202, roleCode: "client-two", clientId: 2 }),
          { id: 203, roleCode: "global:reviewer", roleName: "Reviewer", roleType: RoleType.Global },
        ]);
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, RoleAssignmentTargetType.Employment, 100),
          assignment(201, RoleAssignmentTargetType.Position, 20),
          assignment(202, RoleAssignmentTargetType.Organization, 10, true),
          assignment(203, RoleAssignmentTargetType.Position, 20),
        ]);

      const unfiltered = await resolver.resolveEffectiveRoles({ employmentIds: [100] });
      const clientOne = await resolver.resolveEffectiveRoles({ employmentIds: [100], clientId: 1 });
      const clientTwo = await resolver.resolveEffectiveRoles({ employmentIds: [100], clientId: 2 });

      expect(unfiltered.get(100)).toContainEqual({ id: 203, roleCode: "global:reviewer" });
      expect([...clientOne.entries()]).toEqual([
        [
          100,
          [
            { id: 201, roleCode: "client-one-alpha" },
            { id: 200, roleCode: "client-one-zeta" },
          ],
        ],
      ]);
      expect([...clientTwo.entries()]).toEqual([[100, [{ id: 202, roleCode: "client-two" }]]]);
    },
  );

  testRoleResolution(
    "expands nested mixed ownership from every source before applying client filtering",
    async (db, resolver) => {
      await db.insert(roles).values([
        { ...activeRole({ id: 200, roleCode: "org-duties", clientId: 2 }), roleKind: RoleKind.Composite },
        { ...activeRole({ id: 201, roleCode: "position-duties", clientId: 2 }), roleKind: RoleKind.Composite },
        {
          id: 202,
          roleCode: "global:employment-duties",
          roleName: "Employment duties",
          roleType: RoleType.Global,
          roleKind: RoleKind.Composite,
        },
        activeRole({ id: 203, roleCode: "reader", clientId: 1 }),
        activeRole({ id: 204, roleCode: "approver", clientId: 1 }),
      ]);
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, RoleAssignmentTargetType.Organization, 10, true),
          assignment(201, RoleAssignmentTargetType.Position, 20),
          assignment(202, RoleAssignmentTargetType.Employment, 100),
          assignment(203, RoleAssignmentTargetType.Employment, 100),
        ]);
      await db.insert(roleInclusions).values([
        { containerRoleId: 200, memberRoleId: 201 },
        { containerRoleId: 200, memberRoleId: 202 },
        { containerRoleId: 201, memberRoleId: 203 },
        { containerRoleId: 202, memberRoleId: 203 },
        { containerRoleId: 201, memberRoleId: 204 },
        { containerRoleId: 202, memberRoleId: 204 },
      ]);
      // Traffic suspension for the owning Client does not deactivate its Roles.
      await db.update(clients).set({ status: ClientStatus.Disable }).where(eq(clients.id, 2));
      try {
        const effectiveCodes = async (clientId?: number) => {
          const resolved = await resolver.resolveEffectiveRoles({ employmentIds: [100], clientId });
          return resolved.get(100)?.map(({ roleCode }) => roleCode);
        };
        expect(await effectiveCodes()).toEqual([
          "approver",
          "global:employment-duties",
          "org-duties",
          "position-duties",
          "reader",
        ]);
        expect(await effectiveCodes(1)).toEqual(["approver", "reader"]);

        await db.update(roles).set({ status: RoleStatus.Pause }).where(eq(roles.id, 201));
        expect(await effectiveCodes(1)).toEqual(["approver", "reader"]);
        await db.update(roles).set({ status: RoleStatus.Disable }).where(eq(roles.id, 202));
        expect(await effectiveCodes(1)).toEqual(["reader"]);
        await db.update(roles).set({ status: RoleStatus.Enable }).where(eq(roles.id, 201));
        expect(await effectiveCodes(1)).toEqual(["approver", "reader"]);
      } finally {
        await db.update(clients).set({ status: ClientStatus.Enable }).where(eq(clients.id, 2));
      }
    },
  );

  testRoleResolution(
    "does not resolve a role for a Pending Employment even after its start date",
    async (db, resolver) => {
      await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
      await db.insert(roleAssignments).values(assignment(200, RoleAssignmentTargetType.Employment, 100));
      await db
        .update(employments)
        .set({ status: EmploymentStatus.Pending, startTime: "2000-01-01" })
        .where(eq(employments.id, 100));

      const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });
      expect(result.get(100)).toEqual([]);
    },
  );

  for (const source of getForwardAssignmentSources()) {
    for (const invalidation of getCommonStrictValidityInvalidations()) {
      testRoleResolution(`${source.name} excludes roles when ${invalidation.name}`, async (db, resolver) => {
        await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
        await db.insert(roleAssignments).values(source.createAssignment(200));
        await invalidation.apply(db);

        const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });

        expect(result.get(100)).toEqual([]);
      });
    }

    for (const invalidation of source.parentInvalidations()) {
      testRoleResolution(`${source.name} keeps roles when ${invalidation.name}`, async (db, resolver) => {
        await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
        await db.insert(roleAssignments).values(source.createAssignment(200));
        await invalidation.apply(db);

        const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });

        expect(result.get(100)).toEqual([{ id: 200, roleCode: "effective" }]);
      });
    }
  }

  for (const invalidation of getEmploymentPositionIntegrityInvalidations()) {
    testRoleResolution(
      `position assignment excludes roles when ${invalidation.name} as the assignment target`,
      async (db, resolver) => {
        await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
        await db.insert(roleAssignments).values(assignment(200, RoleAssignmentTargetType.Position, 20));
        await invalidation.apply(db);

        const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });

        expect(result.get(100)).toEqual([]);
      },
    );
  }

  for (const invalidation of getOrganizationTargetInvalidations()) {
    testRoleResolution(`organization assignment excludes roles when ${invalidation.name}`, async (db, resolver) => {
      await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
      await db.insert(roleAssignments).values(assignment(200, RoleAssignmentTargetType.Organization, 10, true));
      await invalidation.apply(db);

      const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });

      expect(result.get(100)).toEqual([]);
    });
  }

  testRoleResolution("uses an input-size-independent number of database queries", async (db, resolver) => {
    await db.insert(roles).values(activeRole({ id: 200, roleCode: "effective", clientId: 1 }));
    await db.insert(roleAssignments).values(assignment(200, RoleAssignmentTargetType.Employment, 100));

    const single = await harness.measureQueries(() => resolver.resolveEffectiveRoles({ employmentIds: [100] }));
    const batch = await harness.measureQueries(() =>
      resolver.resolveEffectiveRoles({ employmentIds: [100, 101, 102, 103, 104, 105] }),
    );

    expect(batch.queryCount).toBe(single.queryCount);
  });

  testRoleResolution("resolves 25,000 employment IDs in one database query", async (db, resolver) => {
    const { measureQueries } = harness;
    const lastEmploymentId = 25_000;

    await db.insert(employments).values({ id: lastEmploymentId, userId: 901, posId: 20, orgId: 12 });
    await db
      .insert(roles)
      .values([
        activeRole({ id: 200, roleCode: "employment-role", clientId: 1 }),
        activeRole({ id: 201, roleCode: "position-role", clientId: 1 }),
        activeRole({ id: 202, roleCode: "organization-role", clientId: 1 }),
      ]);
    await db
      .insert(roleAssignments)
      .values([
        assignment(200, RoleAssignmentTargetType.Employment, 100),
        assignment(201, RoleAssignmentTargetType.Position, 20),
        assignment(202, RoleAssignmentTargetType.Organization, 10, true),
      ]);

    const employmentIds = Array.from({ length: lastEmploymentId }, (_, index) => index + 1);
    const single = await measureQueries(() => resolver.resolveEffectiveRoles({ employmentIds: [100] }));
    const batch = await measureQueries(() => resolver.resolveEffectiveRoles({ employmentIds }));

    expect(single.queryCount).toBe(1);
    expect(batch.queryCount).toBe(single.queryCount);
    expect(batch.result.size).toBe(employmentIds.length);
    expect([...batch.result].filter(([, roles]) => roles.length > 0)).toEqual([
      [
        100,
        [
          { id: 200, roleCode: "employment-role" },
          { id: 202, roleCode: "organization-role" },
          { id: 201, roleCode: "position-role" },
        ],
      ],
      [
        lastEmploymentId,
        [
          { id: 202, roleCode: "organization-role" },
          { id: 201, roleCode: "position-role" },
        ],
      ],
    ]);
  });
});

describe("resolveAffectedUserIds", () => {
  for (const source of getReverseAssignmentSources()) {
    testRoleResolution(
      `${source.name} on an ancestor remains in scope through inactive roles and targets`,
      async (db, resolver) => {
        await db.insert(roles).values([
          { ...activeRole({ id: 300, roleCode: "retired-role", clientId: 1 }), status: RoleStatus.Disable },
          {
            ...activeRole({ id: 301, roleCode: "middle", clientId: 1 }),
            roleKind: RoleKind.Composite,
            status: RoleStatus.Pause,
          },
          { ...activeRole({ id: 302, roleCode: "root", clientId: 1 }), roleKind: RoleKind.Composite },
        ]);
        await db.insert(roleInclusions).values([
          { containerRoleId: 301, memberRoleId: 300 },
          { containerRoleId: 302, memberRoleId: 301 },
        ]);
        await db.insert(roleAssignments).values(source.createAssignment(302));
        await retirePositionAndOrganizations(db);

        const result = await resolver.resolveAffectedUserIds({ roleIds: [300] });

        expect(result).toEqual([900]);
      },
    );

    for (const invalidation of getReverseEmploymentInvalidations()) {
      testRoleResolution(`${source.name} excludes users when ${invalidation.name}`, async (db, resolver) => {
        await db.insert(roles).values(activeRole({ id: 300, roleCode: "role", clientId: 1 }));
        await db.insert(roleAssignments).values(source.createAssignment(300));
        await invalidation.apply(db);

        const result = await resolver.resolveAffectedUserIds({ roleIds: [300] });

        expect(result).toEqual([]);
      });
    }
  }

  testRoleResolution(
    "deduplicates and sorts users across overlapping sources and repeated inputs",
    async (db, resolver) => {
      await db.insert(positions).values([
        {
          id: 21,
          posCode: "disabled-position",
          posName: "Disabled position",
          status: PositionStatus.Disable,
          isDelete: true,
        },
        {
          id: 22,
          posCode: "other-position",
          posName: "Other position",
          status: PositionStatus.Enable,
        },
      ]);
      await db.insert(employments).values([
        { id: 101, userId: 800, posId: 21, orgId: 11 },
        { id: 102, userId: 900, posId: 22, orgId: 10 },
        { id: 103, userId: 700, posId: 22, orgId: 11, status: EmploymentStatus.Disable },
        { id: 104, userId: 600, posId: 22, orgId: 11, isDelete: true },
      ]);
      await db.insert(roles).values({
        ...activeRole({ id: 300, roleCode: "retired-role", clientId: 1 }),
        status: RoleStatus.Disable,
        isDelete: true,
      });
      await db
        .insert(roleAssignments)
        .values([
          assignment(300, RoleAssignmentTargetType.Employment, 100),
          assignment(300, RoleAssignmentTargetType.Employment, 103),
          assignment(300, RoleAssignmentTargetType.Employment, 104),
          assignment(300, RoleAssignmentTargetType.Position, 21),
          assignment(300, RoleAssignmentTargetType.Organization, 10, true),
          assignment(300, RoleAssignmentTargetType.Organization, 11),
        ]);
      await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 12));
      await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, 10));

      const result = await resolver.resolveAffectedUserIds({ roleIds: [300, 300, 999] });

      expect(result).toEqual([800, 900]);
    },
  );

  testRoleResolution("uses an input-size-independent number of database queries", async (db, resolver) => {
    await db.insert(roles).values(activeRole({ id: 300, roleCode: "role", clientId: 1 }));
    await db.insert(roleAssignments).values(assignment(300, RoleAssignmentTargetType.Employment, 100));

    const single = await harness.measureQueries(() => resolver.resolveAffectedUserIds({ roleIds: [300] }));
    const batch = await harness.measureQueries(() =>
      resolver.resolveAffectedUserIds({ roleIds: [300, 301, 302, 303, 304, 305] }),
    );

    expect(batch.queryCount).toBe(single.queryCount);
  });
});

function getReverseAssignmentSources(): Array<{
  name: string;
  createAssignment: (roleId: number) => ReturnType<typeof assignment>;
}> {
  return [
    {
      name: "employment assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Employment, 100),
    },
    {
      name: "position assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Position, 20),
    },
    {
      name: "exact organization assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Organization, 12),
    },
    {
      name: "descendant organization assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Organization, 10, true),
    },
  ];
}

function getReverseEmploymentInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [
    {
      name: "the employment is disabled",
      apply: async (db) => {
        await db.update(employments).set({ status: EmploymentStatus.Disable }).where(eq(employments.id, 100));
      },
    },
    {
      name: "the employment is soft-deleted",
      apply: async (db) => {
        await db.update(employments).set({ isDelete: true }).where(eq(employments.id, 100));
      },
    },
  ];
}

async function retirePositionAndOrganizations(db: DbClient) {
  await db.update(positions).set({ status: PositionStatus.Disable, isDelete: true }).where(eq(positions.id, 20));
  await db
    .update(organizations)
    .set({ status: OrganizationStatus.Disable, isDelete: true })
    .where(inArray(organizations.id, [10, 12]));
}

function getForwardAssignmentSources(): Array<{
  name: string;
  createAssignment: (roleId: number) => ReturnType<typeof assignment>;
  parentInvalidations: () => Array<{
    name: string;
    apply: (db: DbClient) => Promise<void>;
  }>;
}> {
  return [
    {
      name: "employment assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Employment, 100),
      parentInvalidations: getEmploymentParentIntegrityInvalidations,
    },
    {
      name: "position assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Position, 20),
      parentInvalidations: getEmploymentOrganizationIntegrityInvalidations,
    },
    {
      name: "organization assignment",
      createAssignment: (roleId) => assignment(roleId, RoleAssignmentTargetType.Organization, 10, true),
      parentInvalidations: getEmploymentParentIntegrityInvalidations,
    },
  ];
}

function getCommonStrictValidityInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [
    {
      name: "the employment is disabled",
      apply: async (db) => {
        await db.update(employments).set({ status: EmploymentStatus.Disable }).where(eq(employments.id, 100));
      },
    },
    {
      name: "the employment is soft-deleted",
      apply: async (db) => {
        await db.update(employments).set({ isDelete: true }).where(eq(employments.id, 100));
      },
    },
    {
      name: "the role is disabled",
      apply: async (db) => {
        await db.update(roles).set({ status: RoleStatus.Disable }).where(eq(roles.id, 200));
      },
    },
    {
      name: "the role is soft-deleted",
      apply: async (db) => {
        await db.update(roles).set({ isDelete: true }).where(eq(roles.id, 200));
      },
    },
  ];
}

function getEmploymentParentIntegrityInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [...getEmploymentPositionIntegrityInvalidations(), ...getEmploymentOrganizationIntegrityInvalidations()];
}

function getEmploymentPositionIntegrityInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [
    {
      name: "the Employment Position is disabled",
      apply: async (db) => {
        await db.update(positions).set({ status: PositionStatus.Disable }).where(eq(positions.id, 20));
      },
    },
    {
      name: "the Employment Position is soft-deleted",
      apply: async (db) => {
        await db.update(positions).set({ isDelete: true }).where(eq(positions.id, 20));
      },
    },
  ];
}

function getEmploymentOrganizationIntegrityInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [
    {
      name: "the Employment Organization is disabled",
      apply: async (db) => {
        await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 12));
      },
    },
    {
      name: "the Employment Organization is soft-deleted",
      apply: async (db) => {
        await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, 12));
      },
    },
  ];
}

function getOrganizationTargetInvalidations(): Array<{
  name: string;
  apply: (db: DbClient) => Promise<void>;
}> {
  return [
    {
      name: "the assignment target organization is disabled",
      apply: async (db) => {
        await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 10));
      },
    },
    {
      name: "the assignment target organization is soft-deleted",
      apply: async (db) => {
        await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, 10));
      },
    },
  ];
}

async function seedUnassignedEmployment(db: DbClient) {
  await seedOrganization(db, { id: 13, orgCode: "isolated" });
  await seedPosition(db, { id: 21, posCode: "unassigned" });
  await seedUser(db, { id: 905 });
  await seedEmployment(db, { id: 105, userId: 905, posId: 21, orgId: 13 });
}

function activeRole(input: { id: number; roleCode: string; clientId: number }) {
  return {
    ...input,
    roleName: input.roleCode,
    status: RoleStatus.Enable,
  };
}

function assignment(
  roleId: number,
  targetType: RoleAssignmentTargetType,
  targetId: number,
  includeDescendants = false,
) {
  return { roleId, targetType, targetId, includeDescendants };
}
