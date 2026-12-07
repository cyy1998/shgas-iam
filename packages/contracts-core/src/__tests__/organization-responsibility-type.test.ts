import { expect, test } from "bun:test";
import {
  OrganizationResponsibilityAssignmentCardinality,
  OrganizationResponsibilityTypeCodeSchema,
  OrganizationResponsibilityTypeSchema,
} from "../organization-responsibility-type";

const type = {
  code: "safety_owner",
  name: "安全负责人",
  description: null,
  assignmentCardinality: OrganizationResponsibilityAssignmentCardinality.Single,
  displayOrder: 10,
  enabled: true,
};

test("accepts configurable codes, trimmed names and nullable descriptions", () => {
  expect(OrganizationResponsibilityTypeSchema.parse({ ...type, name: " 安全负责人 " })).toEqual(type);
  expect(OrganizationResponsibilityTypeCodeSchema.safeParse("a".repeat(64)).success).toBe(true);
});

test.each(["", "HEAD", "0head", "head-owner", " head", "a".repeat(65)])("rejects invalid code %j", (code) => {
  expect(OrganizationResponsibilityTypeCodeSchema.safeParse(code).success).toBe(false);
});

test.each([
  { name: " " },
  { name: "x".repeat(129) },
  { name: "has\0nul" },
  { name: "\uD800" },
  { description: "x".repeat(1025) },
  { description: "\uDFFF" },
  { assignmentCardinality: "none" },
  { displayOrder: 2 ** 31 },
])("rejects invalid metadata %j", (patch) => {
  expect(OrganizationResponsibilityTypeSchema.safeParse({ ...type, ...patch }).success).toBe(false);
});
