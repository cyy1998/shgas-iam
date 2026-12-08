import { expect, test } from "bun:test";
import { endLockedEmployments } from "@backend/directory/assignment-resolution/employment-lifecycle";
import { endLockedResponsibilityAssignments } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import {
  createOrganizationResponsibilityParentLifecycleGuard,
  createOrganizationResponsibilityParentLifecycleReader,
} from "@backend/directory/assignment-resolution/organization-responsibility/parent-lifecycle";
import { OrganizationHasOpenResponsibilityAssignmentError } from "@backend/directory/domain/organization";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { organizationResponsibilityAssignments as assignments, employments } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrganization,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus as Status,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { asc, eq } from "drizzle-orm";

const getHarness = useDrizzlePostgresTestHarness({ client: { max: 2 } });

test("ending a locked employment and its open assignments clears the parent guard only on commit", async () => {
  const { db, sql } = getHarness();
  await seedDefaultOrganizationResponsibilityTypes(db);
  const user = await seedUser(db);
  const holder = await seedOrganization(db);
  const targetRoot = await seedOrganization(db);
  const target = await seedOrganization(db, { parentId: targetRoot.id });
  const position = await seedPosition(db);
  const employment = await seedEmployment(db, {
    userId: user.id,
    orgId: holder.id,
    posId: position.id,
    startTime: "2026-01-01",
    isPrimary: true,
  });
  const startTime = new Date("2026-01-01T00:00:00Z");
  const historicalEnd = new Date("2026-01-15T00:00:00Z");
  const endTime = new Date("2026-02-01T00:00:00Z");
  const fixture = await db
    .insert(assignments)
    .values([
      {
        employmentId: employment.id,
        targetOrganizationId: target.id,
        typeCode: "head",
        openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
        status: Status.Pause,
        startTime,
      },
      {
        employmentId: employment.id,
        targetOrganizationId: target.id,
        typeCode: "supervising",
        openCardinality: OrganizationResponsibilityAssignmentCardinality.Multiple,
        status: Status.Enable,
        startTime,
      },
      {
        employmentId: employment.id,
        targetOrganizationId: target.id,
        typeCode: "head",
        status: Status.Disable,
        startTime,
        endTime: historicalEnd,
      },
    ])
    .returning({ id: assignments.id });
  const [paused, enabled, historical] = fixture.map(({ id }) => id);
  if (paused === undefined || enabled === undefined || historical === undefined)
    throw new Error("Missing test assignment");
  const guard = createOrganizationResponsibilityParentLifecycleGuard(
    createOrganizationResponsibilityParentLifecycleReader(db),
  );
  const assertCanDisable = () =>
    guard.assertNoOpenAssignmentsTargetingOrganizationSubtree({ organizationId: targetRoot.id });
  const blocked = await captureRejection(assertCanDisable());
  expect(blocked).toBeInstanceOf(OrganizationHasOpenResponsibilityAssignmentError);

  const endEmployment = async (rollback?: Error) => {
    return db.transaction(async (tx) => {
      const [locked] = await tx.select().from(employments).where(eq(employments.id, employment.id)).for("update");
      if (!locked) throw new Error("Missing test employment");
      const store = createOrganizationResponsibilityAssignmentLifecycleStore(tx);
      const pausable = await store.lockAssignmentsForEmployment({ employmentId: employment.id, command: "pause" });
      expect(pausable.map(({ id }) => id)).toEqual([enabled]);
      const selected = await store.lockAssignmentsForEmployments({
        employmentIds: [employment.id, employment.id],
        command: "end",
      });
      expect(selected.map(({ id }) => id)).toEqual([paused, enabled]);
      const lockError = await captureRejection(
        sql`SELECT id FROM organization_responsibility_assignment WHERE id=${paused} FOR UPDATE NOWAIT`,
      );
      expect(extractPostgresError(lockError)?.code).toBe("55P03");

      const result = await endLockedEmployments(
        {
          async updateEmploymentRecord(id, patch) {
            const [row] = await tx
              .update(employments)
              .set(patch)
              .where(eq(employments.id, id))
              .returning({ id: employments.id });
            return row ?? null;
          },
        },
        {
          userId: user.id,
          employments: [locked],
          operationDate: "2026-02-01",
          async endSelectedAssignments() {
            const changes = await endLockedResponsibilityAssignments(store, {
              selectedAssignments: selected,
              endTime,
              employmentId: employment.id,
            });
            return changes.length > 0;
          },
        },
      );
      if (rollback) throw rollback;
      return result;
    });
  };

  const rollback = new Error("Caller aborts the transaction");
  const failure = await captureRejection(endEmployment(rollback));
  expect(failure).toBe(rollback);
  expect(await captureRejection(assertCanDisable())).toBeInstanceOf(OrganizationHasOpenResponsibilityAssignmentError);
  const [stillActive] = await db.select().from(employments).where(eq(employments.id, employment.id));
  expect(stillActive).toMatchObject({ status: EmploymentStatus.Enable, isPrimary: true, endTime: null });

  const committed = await endEmployment();
  await assertCanDisable();
  const [ended] = await db.select().from(employments).where(eq(employments.id, employment.id));
  expect(ended).toMatchObject({ status: EmploymentStatus.Disable, endTime: "2026-02-01", isPrimary: false });
  expect(committed.documentChanges).toEqual([
    { kind: "employment", userId: user.id },
    { kind: "organization-responsibility-assignment", userId: user.id },
  ]);
  const rows = await db
    .select({ id: assignments.id, status: assignments.status, endTime: assignments.endTime })
    .from(assignments)
    .orderBy(asc(assignments.id));
  expect(rows).toEqual([
    { id: paused, status: Status.Disable, endTime },
    { id: enabled, status: Status.Disable, endTime },
    { id: historical, status: Status.Disable, endTime: historicalEnd },
  ]);
});
