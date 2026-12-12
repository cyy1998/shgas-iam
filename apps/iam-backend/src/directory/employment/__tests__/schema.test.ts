import { describe, expect, test } from "bun:test";
import {
  assertValidEmploymentPeriod,
  getEmploymentStatusForDate,
} from "@backend/directory/domain/employment/employment-date";
import { EmploymentInvalidPeriodError } from "@backend/directory/domain/employment/errors";
import { toEmploymentDto } from "@backend/directory/domain/employment/schema";
import {
  EmploymentStatus,
  OrganizationLevel,
  OrganizationType,
  PositionStatus,
  UserStatus,
  UserType,
} from "@iam/contracts-core";

const now = new Date("2026-01-01T00:00:00.000Z");

function base(id: number) {
  return {
    id,
    isDelete: false,
    createTime: now,
    updateTime: now,
  };
}

function orgNode(
  id: number,
  orgCode: string,
  orgName: string,
  orgType: OrganizationType,
  pathIndex: number,
  distanceToAssignedOrg: number,
) {
  return {
    id,
    orgCode,
    orgName,
    orgType,
    level: pathIndex + OrganizationLevel.One,
    parentId: pathIndex === 0 ? -1 : id - 1,
    isVirtual: false,
    isEntity: true,
    pathIndex,
    distanceToAssignedOrg,
  };
}

function employmentInput(
  companyNodes = [
    orgNode(1, "ROOT", "集团", OrganizationType.Company, 0, 2),
    orgNode(2, "COMP", "公司", OrganizationType.Company, 1, 1),
  ],
) {
  const assignedOrg = orgNode(3, "DEPT", "部门", OrganizationType.Department, 2, 0);
  const fullOrgPath = [...companyNodes, assignedOrg].map((node, pathIndex) => ({ ...node, pathIndex }));
  return {
    ...base(10),
    userId: 100,
    posId: 200,
    orgId: assignedOrg.id,
    isPrimary: true,
    status: EmploymentStatus.Enable,
    startTime: "2026-01-01",
    endTime: null,
    description: null,
    user: {
      ...base(100),
      username: "u001",
      wxId: null,
      name: "用户",
      password: null,
      mobile: "13800000000",
      userType: UserType.Formal,
      orderNum: 0,
      status: UserStatus.Enable,
    },
    position: {
      ...base(200),
      posCode: "POS",
      posName: "岗位",
      status: PositionStatus.Enable,
      description: null,
    },
    organization: {
      assignedOrg,
      fullOrgPath,
      companyNodes,
    },
  };
}

describe("toEmploymentDto", () => {
  test("maps structured summaries, full path, and company nodes", () => {
    const input = employmentInput();
    const dto = toEmploymentDto({
      ...input,
      internalNote: "private employment context",
      user: { ...input.user, password: "private password hash", subjectIdentifier: "private-subject" },
      position: { ...input.position, internalNote: "private position context" },
      organization: {
        ...input.organization,
        internalNote: "private organization context",
        assignedOrg: { ...input.organization.assignedOrg, internalNote: "private node context" },
        fullOrgPath: input.organization.fullOrgPath.map((node) => ({ ...node, internalNote: "private path context" })),
        companyNodes: input.organization.companyNodes.map((node) => ({
          ...node,
          internalNote: "private company context",
        })),
      },
    });

    const root = orgNode(1, "ROOT", "集团", OrganizationType.Company, 0, 2);
    const company = orgNode(2, "COMP", "公司", OrganizationType.Company, 1, 1);
    const department = orgNode(3, "DEPT", "部门", OrganizationType.Department, 2, 0);
    expect(dto).toEqual({
      ...base(10),
      userId: 100,
      posId: 200,
      orgId: 3,
      isPrimary: true,
      status: EmploymentStatus.Enable,
      startTime: "2026-01-01",
      endTime: null,
      description: null,
      user: { id: 100, username: "u001", name: "用户", mobile: "13800000000", wxId: null },
      position: { id: 200, posCode: "POS", posName: "岗位" },
      organization: {
        assignedOrg: department,
        fullOrgPath: [root, company, department],
        companyNodes: [root, company],
      },
    });
  });

  test("validates identifiers and text limits before projecting the employment summary", () => {
    const input = employmentInput();
    const position = { ...input.position, posCode: "P".repeat(64), posName: "岗".repeat(128) };
    const description = "A".repeat(500);
    const dto = toEmploymentDto({ ...input, id: 2_147_483_647, description, position });
    expect(dto.description).toBe(description);
    expect(dto.position.posCode).toBe(position.posCode);
    expect(dto.position.posName).toBe(position.posName);

    expect(() => toEmploymentDto({ ...input, id: 2_147_483_648 })).toThrow();
    expect(() => toEmploymentDto({ ...input, description: `${description}A` })).toThrow();
    expect(() => toEmploymentDto({ ...input, position: { ...position, posCode: `${position.posCode}P` } })).toThrow();
    expect(() => toEmploymentDto({ ...input, position: { ...position, posName: `${position.posName}岗` } })).toThrow();
    expect(() => toEmploymentDto({ ...input, position: { ...position, status: 99 } })).toThrow();
  });

  test("returns empty company nodes when no Company ancestor exists", () => {
    const dto = toEmploymentDto(employmentInput([]));

    expect(dto.organization).toEqual({
      assignedOrg: orgNode(3, "DEPT", "部门", OrganizationType.Department, 2, 0),
      fullOrgPath: [{ ...orgNode(3, "DEPT", "部门", OrganizationType.Department, 2, 0), pathIndex: 0 }],
      companyNodes: [],
    });
  });
});

describe("employment dates", () => {
  test.each([
    { startTime: "2026-02-29", endTime: null },
    { startTime: null, endTime: "2026-04-31" },
    { startTime: "2026-01-01T00:00:00Z", endTime: null },
  ])("rejects invalid date-only boundaries at the DTO and period validation", (period) => {
    expect(() => toEmploymentDto({ ...employmentInput(), ...period })).toThrow();
    expect(() => assertValidEmploymentPeriod(period)).toThrow(EmploymentInvalidPeriodError);
  });

  test("accepts leap day and open ends but rejects a same-day interval", () => {
    expect(toEmploymentDto({ ...employmentInput(), startTime: "2028-02-29" }).startTime).toBe("2028-02-29");
    expect(() => assertValidEmploymentPeriod({ startTime: null, endTime: "2028-02-29" })).not.toThrow();
    expect(() => assertValidEmploymentPeriod({ startTime: "2028-02-29", endTime: "2028-02-29" })).toThrow(
      EmploymentInvalidPeriodError,
    );
  });

  test("includes the start date and excludes the end date even while paused", () => {
    const period = { startTime: "2026-03-01", endTime: "2026-03-02" };

    expect(getEmploymentStatusForDate(period, "2026-02-28")).toBe(EmploymentStatus.Pending);
    expect(getEmploymentStatusForDate(period, "2026-03-01")).toBe(EmploymentStatus.Enable);
    expect(getEmploymentStatusForDate(period, "2026-03-01", { preservePause: true })).toBe(EmploymentStatus.Pause);
    expect(getEmploymentStatusForDate(period, "2026-03-02", { preservePause: true })).toBe(EmploymentStatus.Disable);
  });
});
