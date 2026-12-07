import { expect, test } from "bun:test";
import { OrganizationResponsibilityAssignmentCardinality } from "@iam/contracts-core";
import {
  insertOrganizationResponsibilityTypeSchema,
  updateOrganizationResponsibilityTypeSchema,
} from "../organization-responsibility-types";

test("allows database defaults when inserting and individual fields when updating types", () => {
  const type = {
    code: "safety_owner",
    name: "安全负责人",
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
  };
  expect(insertOrganizationResponsibilityTypeSchema.parse(type)).toEqual(type);
  expect(updateOrganizationResponsibilityTypeSchema.parse({ name: " 安全责任人 " })).toEqual({ name: "安全责任人" });
  expect(updateOrganizationResponsibilityTypeSchema.parse({ description: null })).toEqual({ description: null });
});
