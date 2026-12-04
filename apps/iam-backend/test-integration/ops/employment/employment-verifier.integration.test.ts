import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readEmploymentInventory } from "@backend/directory/repositories/employment.repository";
import type { Database } from "@backend/platform/db";
import { createEmploymentVerifier } from "@backend/surfaces/ops/commands/employment/employment-verifier";
import { EmploymentStatus, OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { createOpsPostgresTestHarness } from "../support/postgres-test-harness";

const NOW = new Date("2026-08-11T12:00:00.000Z");
const START = "2026-08-01";

describe("Employment verifier PostgreSQL contract", () => {
  let harness: Awaited<ReturnType<typeof createOpsPostgresTestHarness>>;

  beforeAll(async () => {
    harness = await createOpsPostgresTestHarness();
  });

  beforeEach(async () => {
    await harness.reset();
    await seedParents();
  });

  afterAll(async () => {
    if (harness) await harness.close();
  });

  test("returns success for a valid dataset", async () => {
    await insertEmployment({ id: 1, status: EmploymentStatus.Pending, startTime: "2026-08-12", endTime: "2026-08-15" });
    const verifier = createVerifier();

    const report = await verifier.verify();
    expect(report).toEqual({
      version: 1,
      verifiedAt: NOW.toISOString(),
      status: "passed",
      counts: {
        employments: 1,
        legacyTombstones: 0,
        blockingEmployments: 0,
      },
      failures: [],
    });
  });

  test("aggregates every blocker, keeps tombstones non-blocking, and leaves all allowed tables unchanged", async () => {
    await insertEmployment({ id: 1 });
    await insertEmployment({ id: 2, status: 99, isDelete: true });
    await insertEmployment({ id: 3, status: 99 });
    await insertEmployment({ id: 4, positionId: 21, status: EmploymentStatus.Pending });
    await insertEmployment({ id: 5, organizationId: 31 });
    await insertEmployment({ id: 7, status: EmploymentStatus.Disable });
    await insertEmployment({ id: 12, userId: 11, isPrimary: true });
    await insertEmployment({
      id: 13,
      userId: 11,
      positionId: 22,
      organizationId: 32,
      isPrimary: true,
      status: EmploymentStatus.Pending,
    });
    const before = await readAllowedTables();

    const report = await createVerifier().verify();

    expect(report).toMatchObject({
      status: "failed",
      counts: {
        employments: 8,
        legacyTombstones: 1,
        blockingEmployments: 6,
      },
    });
    expect(report.failures).toEqual([
      {
        code: "unknown-employment-status",
        count: 1,
        employmentIds: [3],
      },
      {
        code: "position-not-effective",
        count: 1,
        employmentIds: [4],
      },
      {
        code: "organization-not-effective",
        count: 1,
        employmentIds: [5],
      },
      {
        code: "ended-employment-missing-end-time",
        count: 1,
        employmentIds: [7],
      },
      {
        code: "multiple-open-primary-employments",
        count: 2,
        employmentIds: [12, 13],
      },
    ]);
    const after = await readAllowedTables();
    expect(after).toEqual(before);
  });

  function createVerifier() {
    return createEmploymentVerifier({
      inventory: { readAll: () => readEmploymentInventory(harness.db as Database) },
      clock: { nowDate: () => NOW },
    });
  }

  async function seedParents() {
    await harness.sql`
      INSERT INTO "user" (id, username, name)
      SELECT id, ${"employment-user-"} || id, ${"Employment User "} || id
      FROM generate_series(1, 13) AS id
    `;
    await harness.sql`
      INSERT INTO position (id, post_code, post_name, status, is_delete)
      VALUES
        (20, 'POS-20', 'Position 20', ${PositionStatus.Enable}, false),
        (21, 'POS-21', 'Position 21', ${PositionStatus.Pause}, false),
        (22, 'POS-22', 'Position 22', ${PositionStatus.Enable}, false)
    `;
    await harness.sql`
      INSERT INTO organization (
        id, org_code, org_name, parent_id, business_parent_id, path, level,
        org_type, status, is_delete
      )
      VALUES
        (30, 'ORG-30', 'Organization 30', -1, -1, '/30', 1, 'Department', ${OrganizationStatus.Enable}, false),
        (31, 'ORG-31', 'Organization 31', -1, -1, '/31', 1, 'Department', ${OrganizationStatus.Disable}, false),
        (32, 'ORG-32', 'Organization 32', -1, -1, '/32', 1, 'Department', ${OrganizationStatus.Enable}, false)
    `;
  }

  async function insertEmployment(input: {
    id: number;
    userId?: number;
    positionId?: number;
    organizationId?: number;
    isPrimary?: boolean;
    status?: number;
    startTime?: string;
    endTime?: string | null;
    isDelete?: boolean;
  }) {
    await harness.sql`
      INSERT INTO employment (
        id, user_id, pos_id, dept_id, is_primary, status, start_time,
        end_time, is_delete
      )
      VALUES (
        ${input.id},
        ${input.userId ?? input.id},
        ${input.positionId ?? 20},
        ${input.organizationId ?? 30},
        ${input.isPrimary ?? false},
        ${input.status ?? EmploymentStatus.Enable},
        ${input.startTime ?? START},
        ${input.endTime ?? null},
        ${input.isDelete ?? false}
      )
    `;
  }

  async function readAllowedTables() {
    const [employments, users, positions, organizations] = await Promise.all([
      harness.sql`SELECT * FROM employment ORDER BY id`,
      harness.sql`SELECT * FROM "user" ORDER BY id`,
      harness.sql`SELECT * FROM position ORDER BY id`,
      harness.sql`SELECT * FROM organization ORDER BY id`,
    ]);
    return {
      employments: [...employments],
      users: [...users],
      positions: [...positions],
      organizations: [...organizations],
    };
  }
});
