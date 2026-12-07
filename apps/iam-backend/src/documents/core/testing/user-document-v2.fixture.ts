import type { DbClient } from "@backend/platform/db";
import {
  clients,
  customAttributeDefinitions,
  employments,
  organizationClosures,
  organizationResponsibilityAssignments,
  organizations,
  positions,
  roles,
  UserDocumentWorkStatus,
  userDocumentRebuildStates,
  users,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { seedDefaultOrganizationResponsibilityTypes } from "@backend/platform/db/testing/seed";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  RoleAssignmentTargetType,
  RoleType,
} from "@iam/contracts-core";

export async function seedUserDocumentV2(
  db: DbClient,
  {
    subjectIdentifier = "62b1eede-a7a5-4b6a-a716-54e3314f790f",
    clientCodes = ["__proto__", "colon:client", "🚀".repeat(64)],
  }: { subjectIdentifier?: string; clientCodes?: [string, string, string] } = {},
) {
  const userId = 1;
  const username = "split-user";
  const mobile = "13800000000";
  const sourceVersion = "7";
  await db.insert(users).values({
    id: userId,
    subjectIdentifier,
    username,
    mobile,
    name: "Split User",
    customAttributes: { remote: false },
  });
  await db.insert(customAttributeDefinitions).values([
    { entityType: "user", code: "remote", valueType: "boolean", displayName: "Remote" },
    { entityType: "organization", code: "floor", valueType: "number", displayName: "Floor" },
  ]);
  const organizationRows = [
    { id: 1, orgCode: "HOLDER", orgName: "Holder" },
    { id: 2, orgCode: "TARGET-Z", orgName: "Target Z", customAttributes: { floor: 2 } },
    { id: 3, orgCode: "TARGET-A", orgName: "Target A", customAttributes: { floor: 0 } },
  ];
  await db.insert(organizations).values(
    organizationRows.map((row) => ({
      ...row,
      orgType: OrganizationType.Department,
      level: OrganizationLevel.One,
      path: String(row.id),
    })),
  );
  await db.insert(organizationClosures).values(
    organizationRows.map(({ id }) => ({
      ancestorId: id,
      descendantId: id,
      depth: 0,
    })),
  );
  await db.insert(positions).values([
    { id: 1, posCode: "A", posName: "Secondary" },
    { id: 2, posCode: "Z", posName: "Primary" },
    { id: 3, posCode: "PAUSED", posName: "Paused" },
  ]);
  await db.insert(employments).values([
    { id: 1, userId, orgId: 1, posId: 1 },
    { id: 2, userId, orgId: 1, posId: 2, isPrimary: true },
    { id: 3, userId, orgId: 1, posId: 3, status: EmploymentStatus.Pause },
  ]);
  await seedDefaultOrganizationResponsibilityTypes(db);
  await db.insert(organizationResponsibilityAssignments).values(
    [
      { employmentId: 2, targetOrganizationId: 2 },
      { employmentId: 2, targetOrganizationId: 3 },
      { employmentId: 3, targetOrganizationId: 3 },
    ].map((row) => ({
      ...row,
      typeCode: "supervising",
      openCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
      startTime: new Date("2026-01-01T00:00:00.000Z"),
      status:
        row.employmentId === 3
          ? OrganizationResponsibilityAssignmentStatus.Pause
          : OrganizationResponsibilityAssignmentStatus.Enable,
    })),
  );
  await db.insert(clients).values(
    clientCodes.map((clientCode, index) => ({
      id: index + 1,
      clientCode,
      clientName: clientCode,
      clientSecret: "test-only",
      extAttributes: {},
    })),
  );
  await db.insert(roles).values([
    ...clientCodes.map((_, index) => ({
      id: index + 1,
      clientId: index + 1,
      roleCode: `role-${index + 1}`,
      roleName: `Role ${index + 1}`,
    })),
    { id: 4, roleCode: "global:reader", roleName: "Reader", roleType: RoleType.Global },
    { id: 5, clientId: 1, roleCode: "role-secondary", roleName: "Secondary Role" },
  ]);
  await db.insert(roleAssignments).values(
    [1, 2, 3, 4, 5].map((roleId) => ({
      roleId,
      targetType: RoleAssignmentTargetType.Employment,
      targetId: roleId === 5 ? 1 : 2,
    })),
  );
  await db.insert(userDocumentRebuildStates).values({
    userId,
    version: sourceVersion,
    status: UserDocumentWorkStatus.Processed,
    processedAt: new Date(),
  });
  return { userId, subjectIdentifier, username, mobile, sourceVersion, clientCodes };
}
