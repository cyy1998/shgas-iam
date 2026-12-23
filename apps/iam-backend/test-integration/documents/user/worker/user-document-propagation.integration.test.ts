import { expect, test } from "bun:test";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { createUserDocumentRecorder } from "@backend/documents/jobs/documents/user";
import { createSourceUnitOfWork } from "@backend/platform/db";
import { organizationResponsibilityAssignments } from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  seedClient,
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq } from "drizzle-orm";
import { drainDocuments, getDocumentQueue, resetDocumentQueue } from "../../../support/document-queue";
import { readUserPublicationRows, resetUserDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const pg = useDocumentsPostgres({
  async reset(harness) {
    await resetUserDocuments(harness);
    await resetDocumentQueue(harness.db);
  },
});
const clock = { nowDate: () => new Date("2026-10-26T10:00:00Z") };

const sources: Array<{ label: string; change: UserDocumentSourceChange; userIds: number[] }> = [
  { label: "user", change: { kind: "user", userId: 1 }, userIds: [1] },
  { label: "employment", change: { kind: "employment", userId: 1 }, userIds: [1] },
  {
    label: "responsibility holder",
    change: { kind: "organization-responsibility-assignment", userId: 2 },
    userIds: [2],
  },
  {
    label: "responsibility catalog",
    change: { kind: "organization-responsibility-type", typeCodes: ["head"] },
    userIds: [2],
  },
  {
    label: "organization and cross-tree holder",
    change: { kind: "organization", organizationId: 10 },
    userIds: [1, 2],
  },
  {
    label: "organization attribute on ancestor",
    change: { kind: "organization-custom-attributes", organizationId: 10 },
    userIds: [],
  },
  {
    label: "organization attribute on direct target",
    change: { kind: "organization-custom-attributes", organizationId: 11 },
    userIds: [1, 2],
  },
  { label: "position", change: { kind: "position", positionId: 10 }, userIds: [1, 2] },
  { label: "role's three target kinds", change: { kind: "role", roleId: 10 }, userIds: [1, 2] },
  {
    label: "removed employment assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Employment, targetId: 100 },
    userIds: [1],
  },
  {
    label: "removed position assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Position, targetId: 10 },
    userIds: [1, 2],
  },
  {
    label: "removed organization assignment target",
    change: { kind: "role-assignment", targetType: RoleAssignmentTargetType.Organization, targetId: 10 },
    userIds: [1],
  },
];

test("each committed source change publishes only its affected users", async () => {
  await seedAssociations();
  const record = createUserDocumentRecorder({ boss: await getDocumentQueue(pg.db), clock });
  const uow = createSourceUnitOfWork(pg.db, { warn() {} });
  const versions = new Map<number, number>();
  for (const { label, change, userIds } of sources) {
    await uow.transaction(async (tx) => {
      if (change.kind === "role-assignment")
        await tx.db.delete(roleAssignments).where(eq(roleAssignments.targetType, change.targetType));
      await record(tx, [change]);
    });
    const { user } = await drainDocuments(pg.db, "user");
    expect(user, label).toEqual(userIds);
    for (const id of userIds) versions.set(id, (versions.get(id) ?? 0) + 1);
  }
  const rows = await readUserPublicationRows(pg.db);
  expect(rows.map((r) => [r.userId, r.sourceVersion, r.requestedVersion, r.dirtyAt])).toEqual(
    [...versions].map(([id, version]) => [id, String(version), String(version), null]),
  );
}, 15_000);

test("rolling back a source change cancels both direct work and affected-user expansion", async () => {
  await seedAssociations();
  const record = createUserDocumentRecorder({ boss: await getDocumentQueue(pg.db), clock });
  const uow = createSourceUnitOfWork(pg.db, { warn() {} });
  const failure = new Error("Source write rejected");
  const error = await captureRejection(
    uow.transaction(async (tx) => {
      await tx.db.delete(roleAssignments);
      await record(tx, [
        { kind: "user", userId: 1 },
        { kind: "position", positionId: 10 },
      ]);
      throw failure;
    }),
  );
  expect(error).toBe(failure);
  expect(await pg.db.select().from(roleAssignments)).toHaveLength(3);
  expect((await drainDocuments(pg.db, "user")).user).toEqual([]);
  expect(await readUserPublicationRows(pg.db)).toEqual([]);
});

async function seedAssociations() {
  await seedDefaultOrganizationResponsibilityTypes(pg.db);
  await seedUser(pg.db, { id: 1, username: "first" });
  await seedUser(pg.db, { id: 2, username: "second" });
  await seedPosition(pg.db, { id: 10, posCode: "POSITION" });
  await seedOrgTree(pg.db, {
    id: 10,
    orgCode: "ROOT",
    orgType: OrganizationType.Company,
    children: [{ id: 11, orgCode: "CHILD", businessParentId: 10 }],
  });
  await seedOrganization(pg.db, { id: 20, orgCode: "OUTSIDE", orgType: OrganizationType.Company });
  await seedEmployment(pg.db, { id: 100, userId: 1, orgId: 11, posId: 10, startTime: "2026-01-01" });
  await seedEmployment(pg.db, { id: 101, userId: 2, orgId: 20, posId: 10, startTime: "2026-01-01" });
  await pg.db.insert(organizationResponsibilityAssignments).values({
    employmentId: 101,
    targetOrganizationId: 11,
    typeCode: "head",
    openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
    status: OrganizationResponsibilityAssignmentStatus.Enable,
    startTime: new Date("2026-01-01T00:00:00Z"),
  });
  const client = await seedClient(pg.db, { id: 10, clientCode: "CLIENT" });
  await seedRole(pg.db, { id: 10, clientId: client.id, roleCode: "ROLE" });
  await seedRoleAssignment(pg.db, { roleId: 10, targetType: RoleAssignmentTargetType.Employment, targetId: 100 });
  await seedRoleAssignment(pg.db, { roleId: 10, targetType: RoleAssignmentTargetType.Position, targetId: 10 });
  await seedRoleAssignment(pg.db, {
    roleId: 10,
    targetType: RoleAssignmentTargetType.Organization,
    targetId: 10,
    includeDescendants: true,
  });
}
