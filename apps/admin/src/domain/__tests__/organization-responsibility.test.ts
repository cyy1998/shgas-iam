import { OrganizationResponsibilityAssignmentStatus as Status } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import {
  assignmentMatchesFilters,
  buildAssignmentListState,
  buildAssignmentSearchQuery,
  classifyResponsibilityMutationError,
  formatOrganizationPath,
  formatOrganizationResponsibilityStatus,
  formatOrganizationResponsibilityType,
  isResponsibilityAccessLost,
  parseAssignmentState,
  responsibilityTypeErrorMessage,
  serializeAssignmentState,
} from "../organization-responsibility";

it("preserves a fixed target, trims the user filter and resets pagination", () => {
  const state = buildAssignmentListState({ targetOrganizationCode: "HR", userText: "  Lee  " }, "FIN", 50);
  expect(state).toEqual({
    targetOrganizationCode: "FIN",
    userText: "Lee",
    lifecycle: "open",
    pageNum: 1,
    pageSize: 50,
  });
  expect(buildAssignmentSearchQuery(state, 20)).toEqual({
    targetOrganizationCode: "FIN",
    userText: "Lee",
    lifecycle: "open",
    pageSize: 20,
  });
});

it("keeps the scope of assignment links and rejects invalid filters", () => {
  const state = { targetOrganizationCode: "FIN", lifecycle: "ended", assignmentId: 9, pageNum: 2 } as const;
  expect(serializeAssignmentState(state)).toBe(
    "/organization-responsibilities/assignments?target=FIN&lifecycle=ended&assignment=9&page=2",
  );
  expect(parseAssignmentState("?target=FIN&lifecycle=ended&assignment=9&page=2")).toEqual(state);
  for (const invalid of ["?target=", "?employment=0", "?assignment=2a", "?pageSize=101", "?lifecycle=unknown"]) {
    expect(parseAssignmentState(invalid)).toBeNull();
  }
});

it("keeps paused responsibilities open and checks the linked holder and target", () => {
  const assignment = {
    status: Status.Pause,
    type: { code: "lead" },
    targetOrganization: { orgCode: "FIN" },
    holder: { employmentId: 12, user: { name: "张三", username: "ZhangSan" } },
  };
  const filters = {
    lifecycle: "open",
    userText: "zhang",
    employmentId: 12,
    typeCode: "lead",
    targetOrganizationCode: "FIN",
  } as const;
  expect(assignmentMatchesFilters(assignment, filters)).toBe(true);
  expect(assignmentMatchesFilters(assignment, { ...filters, targetOrganizationCode: "HR" })).toBe(false);
  expect(assignmentMatchesFilters(assignment, { ...filters, employmentId: 13 })).toBe(false);
  expect(assignmentMatchesFilters(assignment, { ...filters, lifecycle: "ended" })).toBe(false);
  expect(assignmentMatchesFilters({ ...assignment, status: Status.Disable }, { ...filters, lifecycle: "ended" })).toBe(
    true,
  );
});

it("shows deleted organizations and keeps responsibility names distinct from codes", () => {
  expect(
    formatOrganizationPath([
      { orgName: "集团", isDelete: false },
      { orgName: "总部", isDelete: true },
    ]),
  ).toBe("集团 / 总部（已删除）");
  expect(formatOrganizationResponsibilityStatus(Status.Pause)).toBe("暂停");
  expect(formatOrganizationResponsibilityType({ code: "lead", name: "负责人" })).toBe("负责人（lead）");
});

it("distinguishes access loss, service conflicts and missing responses", () => {
  expect(isResponsibilityAccessLost(403)).toBe(true);
  expect(isResponsibilityAccessLost(409)).toBe(false);
  expect(
    classifyResponsibilityMutationError({
      serviceCode: DirectoryErrorCode.OrganizationResponsibilityAssignmentDuplicateOpen,
    }),
  ).toBe("duplicate");
  expect(classifyResponsibilityMutationError({ httpStatus: 500 })).toBe("internal");
  expect(classifyResponsibilityMutationError(undefined)).toBe("network");
  expect(responsibilityTypeErrorMessage({ httpStatus: 409 })).toBe("责任类型操作冲突，请刷新目录后重试");
});
