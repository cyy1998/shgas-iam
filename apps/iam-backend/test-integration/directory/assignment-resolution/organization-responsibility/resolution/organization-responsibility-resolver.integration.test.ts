import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  createOrganizationResponsibilityResolver,
  type OrganizationResponsibilityResolver,
} from "@backend/directory/assignment-resolution/organization-responsibility";
import { expandUserDocumentSource } from "@backend/documents/core/user/worker";
import type { DbClient } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { employments, organizationResponsibilityAssignments, organizations } from "@backend/platform/db/schema/public";
import {
  seedDefaultOrganizationResponsibilityTypes,
  seedEmployment,
  seedOrgTree,
  seedPosition,
  seedUser,
} from "@backend/platform/db/testing/seed";
import {
  OrganizationResponsibilityAssignmentStatus as AssignmentStatus,
  OrganizationResponsibilityAssignmentCardinality as Cardinality,
  EmploymentStatus,
  OrganizationStatus,
  OrganizationType,
} from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import type { PostgresTestHarness } from "../../support/postgres-harness.ts";
import { createPostgresTestHarness } from "../../support/postgres-harness.ts";

const at = new Date("2026-08-20T12:00:00.000Z");
let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
  const { db } = harness;
  await seedDefaultOrganizationResponsibilityTypes(db);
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
    "reads target responsibilities once for holder and user document expansion",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(assignment());
      const resolver = createOrganizationResponsibilityResolver(db);
      const target = { targetOrganizationIds: [20], at };

      const direct = await harness.measureQueries(() =>
        resolver.resolveHolderEmploymentIds({ ...target, includeDescendants: false }),
      );
      const subtree = await harness.measureQueries(() => resolver.resolveHolderEmploymentIds(target));
      const organization = await harness.measureQueries(() =>
        expandUserDocumentSource(db, { kind: "organization", organizationId: 20 }, at),
      );
      const attributes = await harness.measureQueries(() =>
        expandUserDocumentSource(db, { kind: "organization-custom-attributes", organizationId: 20 }, at),
      );

      expect({ direct, subtree, organization, attributes }).toEqual({
        direct: { queryCount: 1, result: [100] },
        subtree: { queryCount: 2, result: [100] },
        organization: { queryCount: 4, result: [900] },
        attributes: { queryCount: 3, result: [900] },
      });
    },
  );

  testResponsibilityResolution(
    "resolves effective responsibilities and cross-tree reverse holders after the Employment cutoff",
    async (db) => {
      await db.update(employments).set({ orgId: 11 }).where(eq(employments.id, 101));
      await db.update(employments).set({ endTime: "2026-08-19" }).where(eq(employments.id, 100));
      await db
        .insert(organizationResponsibilityAssignments)
        .values([
          assignment(100, 21, { typeCode: "supervising" }),
          assignment(),
          assignment(101, 20, { typeCode: "supervising", status: AssignmentStatus.Pause }),
        ]);
      await db.update(organizations).set({ status: OrganizationStatus.Disable }).where(eq(organizations.id, 11));

      const resolver = createOrganizationResponsibilityResolver(db);
      const forward = await resolver.resolveEffectiveResponsibilities({
        employmentIds: [100, 100, 101, 999],
        at,
      });
      const reverse = await resolver.resolveHolderEmploymentIds({
        targetOrganizationIds: [20],
        typeCodes: ["supervising"],
        at,
      });
      const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
        typeCodes: ["head"],
        at,
      });

      expect([...forward.entries()]).toEqual([
        [
          100,
          [
            { typeCode: "head", targetOrganizationId: 20 },
            { typeCode: "supervising", targetOrganizationId: 21 },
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
      await db.execute(sql`UPDATE employment SET status = 99 WHERE id = 101`);
      await db.insert(organizationResponsibilityAssignments).values([
        assignment(),
        ...[
          [100, 20],
          [101, 20],
          [999, 20],
          [100, 999],
        ].map(([employmentId, targetId]) =>
          assignment(employmentId, targetId, {
            status: AssignmentStatus.Disable,
            endTime: new Date("2026-08-19T00:00:00.000Z"),
          }),
        ),
      ]);

      const resolver = createOrganizationResponsibilityResolver(db);
      const forward = await resolver.resolveEffectiveResponsibilities({ employmentIds: [100, 101, 999], at });
      const reverse = await resolver.resolveHolderEmploymentIds({ targetOrganizationIds: [20], at });
      const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
        typeCodes: ["head"],
        at,
      });

      expect([...forward.entries()]).toEqual([
        [100, [{ typeCode: "head", targetOrganizationId: 20 }]],
        [101, []],
        [999, []],
      ]);
      expect(reverse).toEqual([100]);
      expect(catalogHolders).toEqual([100]);
    },
  );

  testResponsibilityResolution("resolves holders across a subtree spanning two target query batches", async (db) => {
    await db.execute(sql`
      INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type)
      SELECT id, 'broad-target-' || id, 'Broad target ' || id, 20, '/20/' || id, 2, ${OrganizationType.Department}
      FROM generate_series(1000, 2001) AS id
    `);
    await db.insert(organizationResponsibilityAssignments).values(assignment(101, 2001, { typeCode: "supervising" }));
    await db.execute(sql`
      INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
      SELECT 20, id, 1 FROM generate_series(1000, 2001) AS id
    `);
    await db.execute(sql`
      INSERT INTO organization_responsibility_assignment
        (employment_id, type_code, open_cardinality, target_organization_id, status, start_time)
      SELECT 100, 'head', 'single', id,
        ${AssignmentStatus.Enable}, '2026-08-01T00:00:00Z'::timestamptz
      FROM generate_series(1000, 1999) AS id
    `);

    const resolver = createOrganizationResponsibilityResolver(db);
    const target = { targetOrganizationIds: [20], at };
    const holders = await resolver.resolveHolderEmploymentIds(target);
    const supervising = await resolver.resolveHolderEmploymentIds({ ...target, typeCodes: ["supervising"] });
    const direct = await resolver.resolveHolderEmploymentIds({ ...target, includeDescendants: false });
    const organization = await expandUserDocumentSource(db, { kind: "organization", organizationId: 20 }, at);
    const attributes = await expandUserDocumentSource(
      db,
      { kind: "organization-custom-attributes", organizationId: 20 },
      at,
    );

    expect(holders).toEqual([100, 101]);
    expect(supervising).toEqual([101]);
    expect(direct).toEqual([]);
    expect(organization.toSorted((left, right) => left - right)).toEqual([900, 901]);
    expect(attributes).toEqual([]);
  });

  testResponsibilityResolution(
    "resolves large employment inputs and preserves empty entries and deduplication",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(assignment());

      const responsibilities = await createOrganizationResponsibilityResolver(db).resolveEffectiveResponsibilities({
        employmentIds: [100, ...Array.from({ length: 65534 }, (_, index) => index + 100), 65633],
        at,
      });

      expect(responsibilities.size).toBe(65534);
      expect(responsibilities.get(100)).toEqual([{ typeCode: "head", targetOrganizationId: 20 }]);
      expect(responsibilities.get(65633)).toEqual([]);
    },
  );

  testResponsibilityResolution("resolves large overlapping target inputs without duplicating holders", async (db) => {
    await db.insert(organizationResponsibilityAssignments).values(assignment(100, 21));

    const holders = await createOrganizationResponsibilityResolver(db).resolveHolderEmploymentIds({
      targetOrganizationIds: [20, 21, ...Array.from({ length: 65534 }, (_, index) => index + 1000), 20],
      at,
    });

    expect(holders).toEqual([100]);
  });

  test.each([
    ["a missing target", assignment(100, 999), { code: "ORGANIZATION_RESPONSIBILITY_INTEGRITY_FAILED" }],
    [
      "a future start time",
      assignment(100, 20, {
        typeCode: "supervising",
        status: AssignmentStatus.Pause,
        startTime: new Date("2026-08-21T00:00:00.000Z"),
      }),
      { reason: "assignment-period-outside-observation" },
    ],
  ])("fails the whole batch for an open assignment with %s", (_, row, expected) =>
    harness.runInRollback(async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(row);
      const resolver = createOrganizationResponsibilityResolver(db);
      const failure = await captureRejection(resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at }));
      expect(failure).toMatchObject({ name: "OrganizationResponsibilityIntegrityError", ...expected });
    }),
  );

  testResponsibilityResolution(
    "PostgreSQL rejects invalid open and ended periods and unknown assignment status",
    async (db) => {
      for (const [status, endTime] of [
        [AssignmentStatus.Enable, "2026-08-19T00:00:00.000Z"],
        [AssignmentStatus.Pause, "2026-08-19T00:00:00.000Z"],
        [AssignmentStatus.Disable, null],
        [99, null],
      ] as const) {
        const failure = await captureRejection(
          db.transaction(async (tx) => {
            await tx.execute(sql`INSERT INTO organization_responsibility_assignment
          (employment_id, type_code, open_cardinality, target_organization_id, status, start_time, end_time)
          VALUES (100, 'head', ${status === AssignmentStatus.Disable ? null : "single"}, 20, ${status}, '2026-08-01T00:00:00Z', ${endTime})`);
          }),
        );
        expect(extractPostgresError(failure)).toMatchObject({
          code: "23514",
          constraint:
            status === 99
              ? "organization_responsibility_assignment_open_cardinality_check"
              : "organization_responsibility_assignment_period_check",
        });
      }
    },
  );

  testResponsibilityResolution("rejects unknown assignment statuses during resolution", async (db) => {
    await db.execute(sql`
      ALTER TABLE organization_responsibility_assignment
        DROP CONSTRAINT organization_responsibility_assignment_open_cardinality_check,
        DROP CONSTRAINT organization_responsibility_assignment_status_check,
        DROP CONSTRAINT organization_responsibility_assignment_period_check
    `);
    await db.insert(organizationResponsibilityAssignments).values(assignment());
    await db.execute(sql`UPDATE organization_responsibility_assignment SET status = 99`);

    await expectResolutionFailure(createOrganizationResponsibilityResolver(db), "assignment-status-unknown");
  });

  testResponsibilityResolution("rejects open assignments whose persisted type is disabled", async (db) => {
    await db.insert(organizationResponsibilityAssignments).values(assignment());
    await db.execute(sql`UPDATE organization_responsibility_type SET enabled = false WHERE code = 'head'`);

    await expectResolutionFailure(createOrganizationResponsibilityResolver(db), "assignment-type-disabled");
  });

  testResponsibilityResolution(
    "ignores ended assignments whose stored Period is after observation time",
    async (db) => {
      await db.insert(organizationResponsibilityAssignments).values(
        assignment(100, 20, {
          status: AssignmentStatus.Disable,
          startTime: new Date("2026-08-21T00:00:00.000Z"),
          endTime: new Date("2026-08-21T01:00:00.000Z"),
        }),
      );

      const resolver = createOrganizationResponsibilityResolver(db);
      await expectNoCurrentResponsibilities(resolver);
    },
  );

  const invalidReferences = [
    ["holder-employment-status-unknown", sql`UPDATE employment SET status=99 WHERE id=100`],
    ["target-organization-status-unknown", sql`UPDATE organization SET status=99 WHERE id=20`],
    [
      "target-organization-not-effective",
      sql`UPDATE organization SET status=${OrganizationStatus.Disable} WHERE id=20`,
    ],
  ] as const;
  for (const [reason, corrupt] of invalidReferences) {
    test.each([AssignmentStatus.Enable, AssignmentStatus.Pause, AssignmentStatus.Disable])(
      `checks ${reason} only for current assignments (status %s)`,
      (status) =>
        harness.runInRollback(async (db) => {
          await db.execute(corrupt);
          const ended = status === AssignmentStatus.Disable;
          await db
            .insert(organizationResponsibilityAssignments)
            .values(assignment(100, 20, { status, endTime: ended ? new Date("2026-08-20T01:00:00.000Z") : undefined }));
          const resolver = createOrganizationResponsibilityResolver(db);
          if (ended) await expectNoCurrentResponsibilities(resolver);
          else await expectResolutionFailure(resolver, reason);
        }),
    );
  }

  testResponsibilityResolution(
    "validates paused responsibilities of other holders and Types for the same target",
    async (db) => {
      await db
        .update(employments)
        .set({ status: EmploymentStatus.Disable, endTime: "2026-08-19" })
        .where(eq(employments.id, 101));
      await db
        .insert(organizationResponsibilityAssignments)
        .values([assignment(), assignment(101, 20, { typeCode: "supervising", status: AssignmentStatus.Pause })]);

      const resolver = createOrganizationResponsibilityResolver(db);
      await expectResolutionFailure(resolver, "holder-employment-not-open");
      const filteredReverseFailure = await captureRejection(
        resolver.resolveHolderEmploymentIds({
          targetOrganizationIds: [20],
          typeCodes: ["head"],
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

  test.each([AssignmentStatus.Enable, AssignmentStatus.Pause])(
    "fails the whole batch on target-wide head corruption even across input batches (status %s)",
    (status) =>
      harness.runInRollback(async (db) => {
        await db.execute(sql`DROP INDEX org_resp_assignment_open_single_unique_idx`);

        await db
          .insert(organizationResponsibilityAssignments)
          .values([assignment(100, 21, { typeCode: "supervising" }), assignment(), assignment(101, 20, { status })]);

        const resolver = createOrganizationResponsibilityResolver(db);
        for (const employmentIds of [[100], [100, ...Array.from({ length: 2000 }, (_, index) => index + 1000), 101]]) {
          const failure = await captureRejection(resolver.resolveEffectiveResponsibilities({ employmentIds, at }));

          expect(failure).toMatchObject({
            name: "OrganizationResponsibilityIntegrityError",
            reason: "single-cardinality-violated",
          });
        }
        await expectResolutionFailure(resolver, "single-cardinality-violated");
        const failure = await captureRejection(
          resolver.resolveHolderEmploymentIds({
            targetOrganizationIds: [21, ...Array.from({ length: 999 }, (_, index) => index + 1000), 20],
            includeDescendants: false,
            typeCodes: ["supervising"],
            at,
          }),
        );
        expect(failure).toMatchObject({
          name: "OrganizationResponsibilityIntegrityError",
          reason: "single-cardinality-violated",
        });
      }),
  );
});

async function expectNoCurrentResponsibilities(resolver: OrganizationResponsibilityResolver) {
  const forward = await resolver.resolveEffectiveResponsibilities({ employmentIds: [100], at });
  const reverse = await resolver.resolveHolderEmploymentIds({ targetOrganizationIds: [20], at });
  const catalogHolders = await resolver.resolveHolderEmploymentIdsByTypes({
    typeCodes: ["head"],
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
    () => resolver.resolveHolderEmploymentIdsByTypes({ typeCodes: ["head"], at }),
  ]) {
    const failure = await captureRejection(resolve());
    expect(failure).toMatchObject({ name: "OrganizationResponsibilityIntegrityError", reason });
  }
}

function assignment(
  employmentId = 100,
  targetOrganizationId = 20,
  overrides: Partial<typeof organizationResponsibilityAssignments.$inferInsert> = {},
) {
  return {
    employmentId,
    targetOrganizationId,
    typeCode: "head",
    openCardinality:
      overrides.status === AssignmentStatus.Disable
        ? null
        : overrides.typeCode === "supervising"
          ? Cardinality.Multiple
          : Cardinality.Single,
    status: AssignmentStatus.Enable,
    startTime: new Date("2026-08-01T00:00:00.000Z"),
    ...overrides,
  };
}
