import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { DbClient } from "@backend/platform/db";
import {
  clients,
  employments,
  organizations,
  positions,
  roleInclusions,
  roles,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  seedClient,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  ClientStatus,
  EmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleKind,
  RoleStatus,
  RoleType,
} from "@iam/contracts-core";
import { eq, inArray } from "drizzle-orm";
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

const employmentTarget = [RoleAssignmentTargetType.Employment, 100] as const;
const positionTarget = [RoleAssignmentTargetType.Position, 20] as const;
const inheritedOrgTarget = [RoleAssignmentTargetType.Organization, 10, true] as const;
const reverseSources = [
  ["employment", employmentTarget],
  ["position", positionTarget],
  ["exact organization", [RoleAssignmentTargetType.Organization, 12]],
  ["organization tree", inheritedOrgTarget],
] as const;

const employmentInvalidations = [
  ["disabled", { status: EmploymentStatus.Disable }],
  ["soft-deleted", { isDelete: true }],
] as const;

describe("resolveEffectiveRoles", () => {
  testRoleResolution(
    "merges and sorts every source, then filters by Client, even after the cutoff",
    async (db, resolver) => {
      await db.update(employments).set({ endTime: "2000-01-02" }).where(eq(employments.id, 100));
      await seedUnassignedEmployment(db);
      await db
        .insert(roles)
        .values([
          activeRole(200, "zeta", 1),
          activeRole(201, "alpha", 1),
          activeRole(202, "other-client", 2),
          activeRole(203, "no-inheritance", 1),
          activeRole(204, "direct-only", 1),
          activeRole(205, "inherited-only", 1),
          { id: 206, roleCode: "global:reviewer", roleName: "Reviewer", roleType: RoleType.Global },
        ]);
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, ...employmentTarget),
          assignment(200, ...positionTarget),
          assignment(200, ...inheritedOrgTarget),
          assignment(201, RoleAssignmentTargetType.Organization, 12),
          assignment(202, ...positionTarget),
          assignment(203, RoleAssignmentTargetType.Organization, 10),
          assignment(204, ...employmentTarget),
          assignment(205, ...inheritedOrgTarget),
          assignment(206, ...positionTarget),
        ]);

      const alpha = { id: 201, roleCode: "alpha" };
      const direct = { id: 204, roleCode: "direct-only" };
      const inherited = { id: 205, roleCode: "inherited-only" };
      const other = { id: 202, roleCode: "other-client" };
      const zeta = { id: 200, roleCode: "zeta" };
      const global = { id: 206, roleCode: "global:reviewer" };
      for (const [clientId, expected] of [
        [undefined, [alpha, direct, global, inherited, other, zeta]],
        [1, [alpha, direct, inherited, zeta]],
        [2, [other]],
      ] as const) {
        const result = await resolver.resolveEffectiveRoles({ employmentIds: [100, 100, 105, 999], clientId });
        expect([...result]).toEqual([
          [100, [...expected]],
          [105, []],
          [999, []],
        ]);
      }
    },
  );

  testRoleResolution(
    "expands nested mixed ownership from every source before applying client filtering",
    async (db, resolver) => {
      await db.insert(roles).values([
        { ...activeRole(200, "org-duties", 2), roleKind: RoleKind.Composite },
        { ...activeRole(201, "position-duties", 2), roleKind: RoleKind.Composite },
        {
          id: 202,
          roleCode: "global:employment-duties",
          roleName: "Employment duties",
          roleType: RoleType.Global,
          roleKind: RoleKind.Composite,
        },
        activeRole(203, "reader", 1),
        activeRole(204, "approver", 1),
      ]);
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, ...inheritedOrgTarget),
          assignment(201, ...positionTarget),
          assignment(202, ...employmentTarget),
          assignment(203, ...employmentTarget),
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
    },
  );

  const sourceRoles = [200, 201, 202];
  const roleCases = [
    ...employmentInvalidations.map(
      ([state, row]) =>
        [
          `employment ${state}`,
          (db: DbClient) => db.update(employments).set(row).where(eq(employments.id, 100)),
          [],
        ] as const,
    ),
    [
      "pending employment past start date",
      (db: DbClient) =>
        db
          .update(employments)
          .set({ status: EmploymentStatus.Pending, startTime: "2000-01-01" })
          .where(eq(employments.id, 100)),
      [],
    ],
    ...(
      [
        ["disabled", { status: RoleStatus.Disable }],
        ["soft-deleted", { isDelete: true }],
      ] as const
    ).map(
      ([state, row]) =>
        [
          `role ${state}`,
          (db: DbClient) => db.update(roles).set(row).where(inArray(roles.id, sourceRoles)),
          [],
        ] as const,
    ),
    ...(
      [
        ["disabled", { status: PositionStatus.Disable }],
        ["soft-deleted", { isDelete: true }],
      ] as const
    ).map(
      ([state, row]) =>
        [
          `position ${state}`,
          (db: DbClient) => db.update(positions).set(row).where(eq(positions.id, 20)),
          [200, 202],
        ] as const,
    ),
    ...(
      [
        ["employment organization", 12, sourceRoles],
        ["assigned ancestor", 10, [200, 201]],
      ] as const
    ).flatMap(
      ([target, id, expected]) =>
        [
          [
            `${target} disabled`,
            (db: DbClient) =>
              db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, id)),
            expected,
          ],
          [
            `${target} soft-deleted`,
            (db: DbClient) => db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, id)),
            expected,
          ],
        ] as const,
    ),
  ] as const;
  for (const [state, mutate, expected] of roleCases) {
    testRoleResolution(`resolves assignment sources with ${state}`, async (db, resolver) => {
      await db.insert(roles).values(sourceRoles.map((id) => activeRole(id, `role-${id}`, 1)));
      await db
        .insert(roleAssignments)
        .values([
          assignment(200, ...employmentTarget),
          assignment(201, ...positionTarget),
          assignment(202, ...inheritedOrgTarget),
        ]);
      await mutate(db);
      const result = await resolver.resolveEffectiveRoles({ employmentIds: [100] });
      expect(result.get(100)?.map(({ id }) => id)).toEqual([...expected]);
    });
  }

  testRoleResolution("resolves 25,000 employment IDs in one database query", async (db, resolver) => {
    const { measureQueries } = harness;
    const lastEmploymentId = 25_000;

    await db.insert(employments).values({ id: lastEmploymentId, userId: 901, posId: 20, orgId: 12 });
    await db
      .insert(roles)
      .values([
        activeRole(200, "employment-role", 1),
        activeRole(201, "position-role", 1),
        activeRole(202, "organization-role", 1),
      ]);
    await db
      .insert(roleAssignments)
      .values([
        assignment(200, ...employmentTarget),
        assignment(201, ...positionTarget),
        assignment(202, ...inheritedOrgTarget),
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
  for (const [source, target] of reverseSources) {
    testRoleResolution(
      `${source} on an ancestor remains in scope through inactive roles and targets`,
      async (db, resolver) => {
        await db.insert(roles).values([
          { ...activeRole(300, "retired-role", 1), status: RoleStatus.Disable },
          {
            ...activeRole(301, "middle", 1),
            roleKind: RoleKind.Composite,
            status: RoleStatus.Pause,
          },
          { ...activeRole(302, "root", 1), roleKind: RoleKind.Composite },
        ]);
        await db.insert(roleInclusions).values([
          { containerRoleId: 301, memberRoleId: 300 },
          { containerRoleId: 302, memberRoleId: 301 },
        ]);
        await db.insert(roleAssignments).values(assignment(302, target[0], target[1], target[2]));
        await retirePositionAndOrganizations(db);

        const result = await resolver.resolveAffectedUserIds({ roleIds: [300] });

        expect(result).toEqual([900]);
      },
    );

    for (const [state, patch] of employmentInvalidations) {
      testRoleResolution(`${source} excludes users when ${state}`, async (db, resolver) => {
        await db.insert(roles).values(activeRole(300, "role", 1));
        await db.insert(roleAssignments).values(assignment(300, target[0], target[1], target[2]));
        await db.update(employments).set(patch).where(eq(employments.id, 100));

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
        ...activeRole(300, "retired-role", 1),
        status: RoleStatus.Disable,
        isDelete: true,
      });
      await db
        .insert(roleAssignments)
        .values([
          assignment(300, ...employmentTarget),
          assignment(300, RoleAssignmentTargetType.Employment, 103),
          assignment(300, RoleAssignmentTargetType.Employment, 104),
          assignment(300, RoleAssignmentTargetType.Position, 21),
          assignment(300, ...inheritedOrgTarget),
          assignment(300, RoleAssignmentTargetType.Organization, 11),
        ]);
      await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 12));
      await db.update(organizations).set({ isDelete: true }).where(eq(organizations.id, 10));

      const result = await resolver.resolveAffectedUserIds({ roleIds: [300, 300, 999] });

      expect(result).toEqual([800, 900]);
    },
  );

  testRoleResolution("uses an input-size-independent number of database queries", async (db, resolver) => {
    await db.insert(roles).values(activeRole(300, "role", 1));
    await db.insert(roleAssignments).values(assignment(300, ...employmentTarget));

    const single = await harness.measureQueries(() => resolver.resolveAffectedUserIds({ roleIds: [300] }));
    const batch = await harness.measureQueries(() =>
      resolver.resolveAffectedUserIds({ roleIds: [300, 301, 302, 303, 304, 305] }),
    );

    expect(batch.queryCount).toBe(single.queryCount);
  });
});

async function retirePositionAndOrganizations(db: DbClient) {
  await db.update(positions).set({ status: PositionStatus.Disable, isDelete: true }).where(eq(positions.id, 20));
  await db
    .update(organizations)
    .set({ status: OrganizationStatus.Disable, isDelete: true })
    .where(inArray(organizations.id, [10, 12]));
}

async function seedUnassignedEmployment(db: DbClient) {
  await seedOrganization(db, { id: 13, orgCode: "isolated" });
  await seedPosition(db, { id: 21, posCode: "unassigned" });
  await seedUser(db, { id: 905 });
  await seedEmployment(db, { id: 105, userId: 905, posId: 21, orgId: 13 });
}

function activeRole(id: number, roleCode: string, clientId: number) {
  return { id, roleCode, clientId, roleName: roleCode, status: RoleStatus.Enable };
}

function assignment(
  roleId: number,
  targetType: RoleAssignmentTargetType,
  targetId: number,
  includeDescendants = false,
) {
  return { roleId, targetType, targetId, includeDescendants };
}
