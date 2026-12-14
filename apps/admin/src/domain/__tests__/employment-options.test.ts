import { expect, it } from "vitest";
import {
  formatActivePositionOption,
  formatEmploymentOption,
  formatEmploymentOptionWithoutId,
  formatEmploymentOrgPath,
} from "../employment-options";

it("prefers the full organization path and uses the assigned organization or a fallback otherwise", () => {
  const assignedOrg = { orgName: "总部" };
  expect(formatEmploymentOrgPath({ assignedOrg, fullOrgPath: [] })).toBe("总部");
  expect(formatEmploymentOrgPath(null)).toBe("—");
  expect(formatEmploymentOrgPath(undefined, "")).toBe("");
});

it("keeps the same employment value with and without the ID in the label", () => {
  const employment = {
    id: 8,
    user: { name: "李", username: "li" },
    position: { posCode: "M", posName: "经理" },
    organization: { fullOrgPath: [{ orgName: "集团" }, { orgName: "总部" }] },
  };
  expect(formatEmploymentOption(employment)).toEqual({ label: "李（li） / 集团 / 总部 / 经理（M） / #8", value: 8 });
  expect(formatEmploymentOptionWithoutId(employment)).toEqual({
    label: "李（li） / 集团 / 总部 / 经理（M）",
    value: 8,
  });
  expect(formatActivePositionOption(employment.position)).toEqual({ label: "经理 (M)", value: "M" });
});
