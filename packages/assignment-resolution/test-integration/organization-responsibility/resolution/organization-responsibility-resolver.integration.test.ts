import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
  OrganizationStatus,
  OrganizationType,
} from "@iam/contracts";
import type { DbClient } from "@iam/db";
import { extractPostgresError } from "@iam/db/postgres-error";
import { employments, organizationResponsibilityAssignments, organizations } from "@iam/db/schema";
import { seedEmployment, seedOrgTree, seedPosition, seedUser } from "@iam/db/testing/seed";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import {
  createOrganizationResponsibilityResolver,
  type OrganizationResponsibilityResolver,
} from "../../../src/organization-responsibility/index.ts";
import type { PostgresTestHarness } from "../../support/postgres-harness.ts";
import { createPostgresTestHarness } from "../../support/postgres-harness.ts";

const at = new Date("2026-08-20T12:00:00.000Z");
let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
  const { db } = harness;
  await seedOrgTree(db, {
    id: 10,
    orgCode: "holder-root",
    children: [{ id: 11, orgCode: "holder-child", children: [{ id: 12, orgCode: "holder-leaf" }] }],
  });
  await seedOrgTree(db, {
    id: 20,
    orgCode: "target-root",
    children: [{ id: 21, orgCode: "target-child" }],
  });
  for (const [id, userId] of [
    [100, 900],
    [101, 901],
  ] as const) {
    await seedUser(db, { id: userId });
    await seedPosition(db, { id });
    await seedEmployment(db, { id, userId, orgId: 12, posId: id, startTime: "2026-01-01" });
  }
});

function testResponsibilityResolution(name: string, work: (db: DbClient) => Promise<void>) {
  test(name, () => harness.runInRollback(work));
}

afterAll(async () => {
  await harness?.close();
});

describe("OrganizationResponsibilityResolver", () => {
  testResponsibilityResolution(
    "resolves effective responsibilities and cross-tree reverse holders after the Employment cutoff",
    async (db) => {
      await db.update(employments).set({ orgId: 11 }).where(eq(employments.id, 101));
      await db.update(employments).set({ endTime: "2026-08-19" }).where(eq(employments.id, 100));
      await db.insert(organizationResponsibilityAssignments).values([
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          targetOrganizationId: 21,
        }),
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
        }),
        assignment({
          employmentId: 101,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          targetOrganizationId: 20,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
        }),
      ]);
      await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 11));

      const resolver = createOrganizationResponsibilityResolver(db);
      const forward = await resolver.resolveEffectiveResponsibilities({
        employmentIds: [100, 100, 101, 999],
        at,
      });
      const reverse = await resolver.resolveHolderEmploymentIds({
        targetOrganizationIds: [20],
        typeCodes: [OrganizationResponsibilityTypeCode.Supervising],
        at,
      });
      const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
        typeCodes: [OrganizationResponsibilityTypeCode.Head],
        at,
      });

      expect([...forward.entries()]).toEqual([
        [
          100,
          [
            { typeCode: OrganizationResponsibilityTypeCode.Head, targetOrganizationId: 20 },
            { typeCode: OrganizationResponsibilityTypeCode.Supervising, targetOrganizationId: 21 },
          ],
        ],
        [101, []],
        [999, []],
      ]);
      expect(reverse).toEqual([100]);
      expect(catalogHolders).toEqual([100]);
    },
  );

  testResponsibilityResolution(
    "resolves current responsibilities without validating ended history for the same targets",
    async (db) => {
      await db
        .update(employments)
        .set({ status: 99 as EmploymentStatus })
        .where(eq(employments.id, 101));
      await db.insert(organizationResponsibilityAssignments).values([
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
        }),
        ...[
          { employmentId: 100, targetOrganizationId: 20 },
          { employmentId: 101, targetOrganizationId: 20 },
          { employmentId: 999, targetOrganizationId: 20 },
          { employmentId: 100, targetOrganizationId: 999 },
        ].map((input) =>
          assignment({
            ...input,
            typeCode: OrganizationResponsibilityTypeCode.Head,
            status: OrganizationResponsibilityAssignmentStatus.Disable,
            endTime: new Date("2026-08-19T00:00:00.000Z"),
          }),
        ),
      ]);

      const resolver = createOrganizationResponsibilityResolver(db);
      const forward = await resolver.resolveEffectiveResponsibilities({ employmentIds: [100, 101, 999], at });
      const reverse = await resolver.resolveHolderEmploymentIds({ targetOrganizationIds: [20], at });
      const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
        typeCodes: [OrganizationResponsibilityTypeCode.Head],
        at,
      });

      expect([...forward.entries()]).toEqual([
        [100, [{ typeCode: OrganizationResponsibilityTypeCode.Head, targetOrganizationId: 20 }]],
        [101, []],
        [999, []],
      ]);
      expect(reverse).toEqual([100]);
      expect(catalogHolders).toEqual([100]);
    },
  );

  testResponsibilityResolution(
    "fails the whole batch when an enabled assignment has an invalid target reference",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 999,
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);

      const failure = await captureFailure(resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at }));

      expect(failure).toMatchObject({
        name: "OrganizationResponsibilityIntegrityError",
        code: "ORGANIZATION_RESPONSIBILITY_INTEGRITY_FAILED",
      });
    },
  );

  testResponsibilityResolution("resolves holders across a subtree spanning two target query batches", async (db) => {
    await db.execute(sql`
      INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type)
      SELECT id, 'broad-target-' || id, 'Broad target ' || id, 20, '/20/' || id, 2, ${OrganizationType.Department}
      FROM generate_series(1000, 2001) AS id
    `);
    await db.insert(organizationResponsibilityAssignments).values(
      assignment({
        employmentId: 101,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        targetOrganizationId: 2001,
      }),
    );
    await db.execute(sql`
      INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
      SELECT 20, id, 1 FROM generate_series(1000, 2001) AS id
    `);
    await db.execute(sql`
      INSERT INTO organization_responsibility_assignment
        (employment_id, type_code, target_organization_id, status, start_time)
      SELECT 100, ${OrganizationResponsibilityTypeCode.Head}, id,
        ${OrganizationResponsibilityAssignmentStatus.Enable}, '2026-08-01T00:00:00Z'::timestamptz
      FROM generate_series(1000, 1999) AS id
    `);

    const holders = await createOrganizationResponsibilityResolver(db).resolveHolderEmploymentIds({
      targetOrganizationIds: [20],
      at,
    });

    expect(holders).toEqual([100, 101]);
  });

  testResponsibilityResolution(
    "resolves large employment inputs and preserves empty entries and deduplication",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
        }),
      );

      const responsibilities = await createOrganizationResponsibilityResolver(db).resolveEffectiveResponsibilities({
        employmentIds: [100, ...Array.from({ length: 65534 }, (_, index) => index + 100), 65633],
        at,
      });

      expect(responsibilities.size).toBe(65534);
      expect(responsibilities.get(100)).toEqual([
        { typeCode: OrganizationResponsibilityTypeCode.Head, targetOrganizationId: 20 },
      ]);
      expect(responsibilities.get(65633)).toEqual([]);
    },
  );

  testResponsibilityResolution("resolves large overlapping target inputs without duplicating holders", async (db) => {
    await db.insert(organizationResponsibilityAssignments).values(
      assignment({
        employmentId: 100,
        typeCode: OrganizationResponsibilityTypeCode.Head,
        targetOrganizationId: 21,
      }),
    );

    const holders = await createOrganizationResponsibilityResolver(db).resolveHolderEmploymentIds({
      targetOrganizationIds: [20, 21, ...Array.from({ length: 65534 }, (_, index) => index + 1000), 20],
      at,
    });

    expect(holders).toEqual([100]);
  });

  testResponsibilityResolution(
    "fails the whole batch when an open assignment is scheduled after observation time",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          targetOrganizationId: 20,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
          startTime: new Date("2026-08-21T00:00:00.000Z"),
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);
      const failure = await captureFailure(resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at }));

      expect(failure).toMatchObject({
        name: "OrganizationResponsibilityIntegrityError",
        reason: "assignment-period-outside-observation",
      });
    },
  );

  testResponsibilityResolution(
    "PostgreSQL rejects invalid open and ended periods and unknown assignment status",
    async (db) => {
      for (const [status, endTime, constraint] of [
        [
          OrganizationResponsibilityAssignmentStatus.Enable,
          "2026-08-19T00:00:00.000Z",
          "organization_responsibility_assignment_period_check",
        ],
        [
          OrganizationResponsibilityAssignmentStatus.Pause,
          "2026-08-19T00:00:00.000Z",
          "organization_responsibility_assignment_period_check",
        ],
        [
          OrganizationResponsibilityAssignmentStatus.Disable,
          null,
          "organization_responsibility_assignment_period_check",
        ],
        [99, null, "organization_responsibility_assignment_period_check"],
      ] as const) {
        const failure = await captureRejection(
          db.transaction(async (tx) => {
            await tx.execute(sql`INSERT INTO organization_responsibility_assignment
          (employment_id, type_code, target_organization_id, status, start_time, end_time)
          VALUES (100, 'head', 20, ${status}, '2026-08-01T00:00:00Z', ${endTime})`);
          }),
        );
        expect(extractPostgresError(failure)).toMatchObject({ code: "23514", constraint });
      }
    },
  );

  testResponsibilityResolution(
    "ignores ended assignments whose stored Period is after observation time",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
          status: OrganizationResponsibilityAssignmentStatus.Disable,
          startTime: new Date("2026-08-21T00:00:00.000Z"),
          endTime: new Date("2026-08-21T01:00:00.000Z"),
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);
      await expectNoCurrentResponsibilities(resolver);
    },
  );

  test.each([
    OrganizationResponsibilityAssignmentStatus.Enable,
    OrganizationResponsibilityAssignmentStatus.Pause,
    OrganizationResponsibilityAssignmentStatus.Disable,
  ])("checks unknown holder statuses only for current assignments (status %s)", (status) =>
    harness.runInRollback(async (db) => {
      await db.execute(sql`UPDATE employment SET status=99 WHERE id=100`);
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
          status,
          endTime:
            status === OrganizationResponsibilityAssignmentStatus.Disable
              ? new Date("2026-08-20T01:00:00.000Z")
              : undefined,
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);
      if (status === OrganizationResponsibilityAssignmentStatus.Disable)
        await expectNoCurrentResponsibilities(resolver);
      else await expectResolutionFailure(resolver, "holder-employment-status-unknown");
    }),
  );

  test.each([
    OrganizationResponsibilityAssignmentStatus.Enable,
    OrganizationResponsibilityAssignmentStatus.Pause,
    OrganizationResponsibilityAssignmentStatus.Disable,
  ])("checks unknown target statuses only for current assignments (status %s)", (status) =>
    harness.runInRollback(async (db) => {
      await db.execute(sql`UPDATE organization SET status=99 WHERE id=20`);
      await db.insert(organizationResponsibilityAssignments).values(
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
          status,
          endTime:
            status === OrganizationResponsibilityAssignmentStatus.Disable
              ? new Date("2026-08-20T01:00:00.000Z")
              : undefined,
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);
      if (status === OrganizationResponsibilityAssignmentStatus.Disable)
        await expectNoCurrentResponsibilities(resolver);
      else await expectResolutionFailure(resolver, "target-organization-status-unknown");
    }),
  );

  testResponsibilityResolution(
    "validates paused responsibilities of other holders and Types for the same target",
    async (db) => {
      await db
        .update(employments)
        .set({ status: EmploymentStatus.Disable, endTime: "2026-08-19" })
        .where(eq(employments.id, 101));
      await db.insert(organizationResponsibilityAssignments).values([
        assignment({
          employmentId: 100,
          typeCode: OrganizationResponsibilityTypeCode.Head,
          targetOrganizationId: 20,
        }),
        assignment({
          employmentId: 101,
          typeCode: OrganizationResponsibilityTypeCode.Supervising,
          targetOrganizationId: 20,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
        }),
      ]);

      const resolver = createOrganizationResponsibilityResolver(db);
      await expectResolutionFailure(resolver, "holder-employment-not-open");
      const filteredReverseFailure = await captureFailure(
        resolver.resolveHolderEmploymentIds({
          targetOrganizationIds: [20],
          typeCodes: [OrganizationResponsibilityTypeCode.Head],
          at,
        }),
      );
      expect(filteredReverseFailure).toMatchObject({
        name: "OrganizationResponsibilityIntegrityError",
        reason: "holder-employment-not-open",
      });

      await db
        .update(employments)
        .set({ status: EmploymentStatus.Pending, startTime: "2026-08-20", endTime: null })
        .where(eq(employments.id, 101));
      const reverse = await resolver.resolveHolderEmploymentIds({
        targetOrganizationIds: [20],
        at,
      });
      expect(reverse).toEqual([100]);
    },
  );

  test.each([OrganizationResponsibilityAssignmentStatus.Enable, OrganizationResponsibilityAssignmentStatus.Pause])(
    "fails the whole batch on target-wide head corruption even across input batches (status %s)",
    (status) =>
      harness.runInRollback(async (db) => {
        await db.execute(sql`DROP INDEX org_resp_assignment_open_head_unique_idx`);

        await db.insert(organizationResponsibilityAssignments).values([
          assignment({
            employmentId: 100,
            typeCode: OrganizationResponsibilityTypeCode.Head,
            targetOrganizationId: 20,
          }),
          assignment({
            employmentId: 101,
            typeCode: OrganizationResponsibilityTypeCode.Head,
            targetOrganizationId: 20,
            status,
          }),
        ]);

        const resolver = createOrganizationResponsibilityResolver(db);
        for (const employmentIds of [[100], [100, ...Array.from({ length: 2000 }, (_, index) => index + 1000), 101]]) {
          const failure = await captureFailure(resolver.resolveEffectiveResponsibilities({ employmentIds, at }));

          expect(failure).toMatchObject({
            name: "OrganizationResponsibilityIntegrityError",
            reason: "head-cardinality-violated",
          });
        }
        await expectResolutionFailure(resolver, "head-cardinality-violated");
      }),
  );
});

async function expectNoCurrentResponsibilities(resolver: OrganizationResponsibilityResolver) {
  const forward = await resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at });
  const reverse = await resolver.resolveHolderEmploymentIds({ targetOrganizationIds: [20], at });
  const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
    typeCodes: [OrganizationResponsibilityTypeCode.Head],
    at,
  });
  expect([...forward.entries()]).toEqual([[100, []]]);
  expect(reverse).toEqual([]);
  expect(catalogHolders).toEqual([]);
}

async function expectResolutionFailure(resolver: OrganizationResponsibilityResolver, reason: string) {
  for (const resolve of [
    () => resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at }),
    () => resolver.resolveHolderEmploymentIds({ targetOrganizationIds: [20], at }),
    () => resolver.resolveHolderEmploymentIdsByTypes({ typeCodes: [OrganizationResponsibilityTypeCode.Head], at }),
  ]) {
    const failure = await captureFailure(resolve());
    expect(failure).toMatchObject({ name: "OrganizationResponsibilityIntegrityError", reason });
  }
}

function assignment(input: {
  employmentId: number;
  typeCode: OrganizationResponsibilityTypeCode;
  targetOrganizationId: number;
  status?: OrganizationResponsibilityAssignmentStatus;
  startTime?: Date;
  endTime?: Date;
}) {
  return {
    ...input,
    status: input.status ?? OrganizationResponsibilityAssignmentStatus.Enable,
    startTime: input.startTime ?? new Date("2026-08-01T00:00:00.000Z"),
  };
}

async function captureFailure(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  return undefined;
}
