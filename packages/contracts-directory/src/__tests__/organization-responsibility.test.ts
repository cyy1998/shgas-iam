import { describe, expect, test } from "bun:test";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import { getAuditActionLabel, ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS } from "../audit/actions";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS } from "../organization-responsibility";

describe("Organization Responsibility contracts", () => {
  test("publishes canonical audit actions for configurable types", () => {
    expect(ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS).toEqual({
      create: "admin.organization_responsibility_type.create",
      update: "admin.organization_responsibility_type.update",
      enable: "admin.organization_responsibility_type.enable",
      disable: "admin.organization_responsibility_type.disable",
    });
    expect(Object.values(ORGANIZATION_RESPONSIBILITY_TYPE_AUDIT_ACTIONS).map(getAuditActionLabel)).toEqual([
      "创建组织责任类型",
      "编辑组织责任类型",
      "启用组织责任类型",
      "停用组织责任类型",
    ]);
  });

  test("publishes a dedicated enable-pause-disable assignment lifecycle", () => {
    expect(OrganizationResponsibilityAssignmentStatus.Enable).toBe(1);
    expect(OrganizationResponsibilityAssignmentStatus.Pause).toBe(2);
    expect(OrganizationResponsibilityAssignmentStatus.Disable).toBe(3);
  });

  test("publishes the stable Assignment lifecycle command vocabulary", () => {
    expect(ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS).toEqual({
      Pause: "pause",
      Resume: "resume",
      End: "end",
    });
  });
});
