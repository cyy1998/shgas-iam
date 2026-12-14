import { RoleAssignmentTargetType } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { formatClientOptions, formatPositionOption, normalizeAssignmentCreateInput } from "../role-assignment";

it("preserves the selected client label, skipping duplicate codes and empty entries", () => {
  expect(
    formatClientOptions([{ clientCode: "a", clientName: "Other" }, {}, { clientCode: "b" }], {
      value: "a",
      label: "App",
    }),
  ).toEqual([
    { value: "a", label: "App（a）" },
    { value: "b", label: "b" },
  ]);
  expect(formatPositionOption({ posName: "经理", posCode: "M" })).toEqual({ value: "M", label: "经理（M）" });
});

it("defaults organization assignments to descendants but honors an explicit exclusion", () => {
  expect(normalizeAssignmentCreateInput({ orgCode: "FIN", employmentId: 7 })).toEqual({
    targetType: RoleAssignmentTargetType.Organization,
    orgCode: "FIN",
    includeDescendants: true,
  });
  expect(normalizeAssignmentCreateInput({ orgCode: "FIN", includeDescendants: false }).includeDescendants).toBe(false);
});

it("removes hidden organization fields from position and employment payloads", () => {
  expect(
    normalizeAssignmentCreateInput({
      targetType: RoleAssignmentTargetType.Position,
      orgCode: "ORG",
      posCode: "FIN-001",
      includeDescendants: true,
    }),
  ).toEqual({
    targetType: RoleAssignmentTargetType.Position,
    posCode: "FIN-001",
  });

  expect(
    normalizeAssignmentCreateInput({
      targetType: RoleAssignmentTargetType.Employment,
      orgCode: "ORG",
      employmentId: 42,
      includeDescendants: true,
    }),
  ).toEqual({
    targetType: RoleAssignmentTargetType.Employment,
    employmentId: 42,
  });
});
