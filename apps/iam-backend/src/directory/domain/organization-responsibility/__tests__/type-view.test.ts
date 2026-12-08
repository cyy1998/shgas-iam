import { expect, test } from "bun:test";
import { OrganizationResponsibilityAssignmentCardinality } from "@iam/contracts-core";
import { OrganizationResponsibilityTypeViewSchema } from "../schema";

test("accepts a configured type and rejects extra fields", () => {
  const type = {
    code: "safety_owner",
    name: "安全负责人",
    description: null,
    assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
    displayOrder: 0,
    enabled: false,
  };
  expect(OrganizationResponsibilityTypeViewSchema.parse(type)).toEqual(type);
  expect(OrganizationResponsibilityTypeViewSchema.safeParse({ ...type, id: 1 }).success).toBe(false);
});
