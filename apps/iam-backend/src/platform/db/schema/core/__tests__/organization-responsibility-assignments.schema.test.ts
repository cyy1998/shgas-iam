import { describe, expect, test } from "bun:test";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityAssignmentStatus,
} from "@iam/contracts-core";
import { getTableConfig } from "drizzle-orm/pg-core";
import {
  insertOrganizationResponsibilityAssignmentSchema,
  organizationResponsibilityAssignments,
  selectOrganizationResponsibilityAssignmentSchema,
} from "../organization-responsibility-assignments";

function tableConfig() {
  return getTableConfig(organizationResponsibilityAssignments);
}

describe("organization responsibility assignment schema", () => {
  test("owns immutable bindings and lifecycle without runtime source or soft delete fields", () => {
    expect(tableConfig().columns.map((column) => column.name)).toEqual([
      "id",
      "employment_id",
      "type_code",
      "open_cardinality",
      "target_organization_id",
      "status",
      "start_time",
      "end_time",
      "create_time",
      "update_time",
    ]);

    expect(
      selectOrganizationResponsibilityAssignmentSchema.parse({
        id: 1,
        employmentId: 2,
        typeCode: "safety_owner",
        openCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
        targetOrganizationId: 3,
        status: OrganizationResponsibilityAssignmentStatus.Enable,
        startTime: new Date("2026-08-20T00:00:00.000Z"),
        endTime: null,
        createTime: new Date("2026-08-20T00:00:00.000Z"),
        updateTime: new Date("2026-08-20T00:00:00.000Z"),
      }),
    ).toMatchObject({ id: 1, employmentId: 2, targetOrganizationId: 3 });

    expect(insertOrganizationResponsibilityAssignmentSchema.keyof().options.sort()).toEqual([
      "employmentId",
      "endTime",
      "openCardinality",
      "startTime",
      "status",
      "targetOrganizationId",
      "typeCode",
    ]);
  });

  test("constrains type, lifecycle, and period invariants at the row boundary", () => {
    expect(
      tableConfig()
        .checks.map((check) => check.name)
        .sort(),
    ).toEqual([
      "organization_responsibility_assignment_open_cardinality_check",
      "organization_responsibility_assignment_period_check",
      "organization_responsibility_assignment_status_check",
    ]);
  });
});
