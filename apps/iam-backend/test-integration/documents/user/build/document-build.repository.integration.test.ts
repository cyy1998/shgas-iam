import { describe, expect, mock, test } from "bun:test";
import { createOrganizationResponsibilityResolver } from "@backend/directory/assignment-resolution/organization-responsibility";
import { UserDocumentSourceIntegrityError } from "@backend/documents/core/user/build/document-build.error";
import { createDocumentBuildRepository } from "@backend/documents/core/user/build/document-build.repository";
import { createUserDocumentBuildRepository } from "@backend/documents/core/user/build/user-document-build.repository";
import { createUserDocumentBuilder } from "@backend/documents/core/user/build/user-document-builder";
import type { DbClient } from "@backend/platform/db";
import { organizationResponsibilityAssignments } from "@backend/platform/db/schema/public";
import {
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedOrgTree,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationStatus,
  OrganizationType,
  PositionStatus,
} from "@iam/contracts-core";
import { resetUserDocuments, useDocumentsPostgres } from "../../support/documents-testkit";

const at = new Date("2026-08-20T12:00:00.000Z");

describe("User Document build repository", () => {
  const harness = useDocumentsPostgres({ reset: resetUserDocuments });

  test("loads the resolver identity with the current cross-tree target path", async () => {
    await seedResponsibility(harness.db);
    const resolveEffectiveRoles = mock(async () => new Map());
    const repository = createDocumentBuildRepository(
      harness.db,
      { resolveEffectiveRoles },
      createOrganizationResponsibilityResolver(harness.db),
    );

    const dataset = await repository.loadByUserIds([1], at);

    expect(dataset.responsibilityRows).toEqual([
      {
        employmentId: 100,
        typeCode: "head",
        customAttributes: {},
        targetOrganization: {
          code: "TARGET",
          name: "TARGET",
          type: OrganizationType.Department,
          path: [
            {
              code: "TARGET-ROOT",
              name: "TARGET-ROOT",
              type: OrganizationType.Department,
              level: OrganizationLevel.One,
              distanceToTarget: 1,
            },
            { level: 2, distanceToTarget: 0, code: "TARGET", name: "TARGET", type: OrganizationType.Department },
          ],
        },
      },
    ]);
  });

  test("isolates an incomplete cross-tree responsibility path inside one source snapshot", async () => {
    await seedResponsibility(harness.db);
    await seedUser(harness.db, { id: 2, username: "user2", name: "User 2" });
    await harness.sql`UPDATE organization SET parent_id=-1 WHERE id=31`;

    const results = await harness.db.transaction(
      async (tx) => {
        const builder = createUserDocumentBuilder({
          db: tx,
          roleAssignmentResolver: { resolveEffectiveRoles: async () => new Map() },
          responsibilityResolver: createOrganizationResponsibilityResolver(tx),
          clock: { nowDate: () => at },
          config: { batchSize: 10 },
        });
        return await builder.buildManyResults([
          { userId: 1, sourceVersion: "9007199254740993" },
          { userId: 2, sourceVersion: "8" },
        ]);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    expect(results).toMatchObject([
      { userId: 1, sourceVersion: "9007199254740993", status: "failed" },
      { userId: 2, sourceVersion: "8", status: "built", document: { document: { username: "user2" } } },
    ]);
    if (results[0]?.status !== "failed") throw new Error("Expected malformed responsibility target to fail");
    expect(results[0].error).toBeInstanceOf(UserDocumentSourceIntegrityError);
  });

  test("isolates a role with missing Client ownership from unrelated users", async () => {
    await seedResponsibility(harness.db);
    await seedUser(harness.db, { id: 2, username: "user2", name: "User 2" });
    const results = await harness.db.transaction(
      async (tx) => {
        const builder = createUserDocumentBuilder({
          db: tx,
          roleAssignmentResolver: {
            async resolveEffectiveRoles({ employmentIds }) {
              return new Map(employmentIds.map((id) => [id, [{ id: 999, roleCode: "missing-owner" }]]));
            },
          },
          responsibilityResolver: createOrganizationResponsibilityResolver(tx),
          clock: { nowDate: () => at },
          config: { batchSize: 10 },
        });
        return await builder.buildManyResults([
          { userId: 1, sourceVersion: "8" },
          { userId: 2, sourceVersion: "9" },
        ]);
      },
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );

    expect(results).toMatchObject([
      { userId: 1, status: "failed" },
      { userId: 2, status: "built", document: { document: { username: "user2" } } },
    ]);
    if (results[0]?.status !== "failed") throw new Error("Expected missing role ownership to fail");
    expect(results[0].error).toBeInstanceOf(UserDocumentSourceIntegrityError);
  });

  test("loads every Open Employment and unfiltered parent facts for the Builder integrity guard", async () => {
    const { db } = harness;
    await seedUser(db, { id: 1, username: "user1", name: "User 1" });
    await seedPosition(db, { id: 10, posCode: "active", posName: "Active", status: PositionStatus.Enable });
    await seedPosition(db, {
      id: 11,
      posCode: "inactive",
      posName: "Inactive",
      status: PositionStatus.Disable,
      isDelete: true,
    });
    await seedOrganization(db, { id: 20, orgCode: "active", orgName: "Active", status: OrganizationStatus.Enable });
    await seedOrganization(db, {
      id: 21,
      orgCode: "inactive",
      orgName: "Inactive",
      status: OrganizationStatus.Disable,
      isDelete: true,
    });
    for (const values of [
      { id: 100, userId: 1, posId: 10, orgId: 20, status: EmploymentStatus.Enable },
      { id: 101, userId: 1, posId: 11, orgId: 21, status: EmploymentStatus.Pause },
      { id: 102, userId: 1, posId: 10, orgId: 21, status: EmploymentStatus.Disable },
      { id: 103, userId: 1, posId: 11, orgId: 20, status: EmploymentStatus.Enable, isDelete: true },
    ]) {
      await seedEmployment(db, values);
    }
    const resolveEffectiveRoles = mock(async (_input: { employmentIds: readonly number[] }) => new Map());
    const repository = createUserDocumentBuildRepository(harness.db, { resolveEffectiveRoles });

    const dataset = await repository.loadByUserIds([1]);

    expect(dataset.employments.map((row) => row.id).sort((left, right) => left - right)).toEqual([100, 101]);
    expect(
      dataset.positions
        .map((row) => ({ id: row.id, status: row.status, isDelete: row.isDelete }))
        .sort((left, right) => left.id - right.id),
    ).toEqual([
      { id: 10, status: PositionStatus.Enable, isDelete: false },
      { id: 11, status: PositionStatus.Disable, isDelete: true },
    ]);
    expect(
      dataset.orgPathRows
        .map((row) => ({ id: row.id, status: row.status, isDelete: row.isDelete }))
        .sort((left, right) => left.id - right.id),
    ).toEqual([
      { id: 20, status: OrganizationStatus.Enable, isDelete: false },
      { id: 21, status: OrganizationStatus.Disable, isDelete: true },
    ]);
    expect(resolveEffectiveRoles).toHaveBeenCalledTimes(1);
    const resolvedEmploymentIds = resolveEffectiveRoles.mock.calls[0]?.[0].employmentIds;
    expect(resolvedEmploymentIds?.toSorted((left, right) => left - right)).toEqual([100, 101]);
  });
});

async function seedResponsibility(db: DbClient) {
  await seedDefaultOrganizationResponsibilityTypes(db);
  await seedUser(db, { id: 1, username: "user1", name: "User 1" });
  await seedPosition(db, {
    id: 10,
    posCode: "holder-position",
    posName: "Holder Position",
    status: PositionStatus.Enable,
  });
  await seedOrgTree(db, { id: 20, orgCode: "HOLDER" });
  await seedOrgTree(db, {
    id: 30,
    orgCode: "TARGET-ROOT",
    children: [{ id: 31, orgCode: "TARGET" }],
  });
  await seedEmployment(db, {
    id: 100,
    userId: 1,
    posId: 10,
    orgId: 20,
    status: EmploymentStatus.Enable,
    startTime: "2026-01-01",
  });
  await db.insert(organizationResponsibilityAssignments).values({
    employmentId: 100,
    typeCode: "head",
    openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
    targetOrganizationId: 31,
    status: OrganizationResponsibilityAssignmentStatus.Enable,
    startTime: new Date("2026-08-01T00:00:00.000Z"),
  });
}
