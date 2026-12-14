import type { CustomAttributeDefinition } from "@iam/contracts-core/custom-attributes";
import { expect, it } from "vitest";
import { getCustomAttributeFormPatch } from "../custom-attribute-form";

const skills = {
  entityType: "user",
  code: "skills",
  valueType: "text_list",
  displayName: "技能",
  enabled: true,
  description: null,
  orderNum: 0,
  options: [],
} satisfies CustomAttributeDefinition;

it("drops blank text list entries without changing the order or content of the remaining entries", () => {
  const patch = getCustomAttributeFormPatch(() => true, [skills], { skills: ["第一项", "", " \t\n", " 第二项 "] });
  expect(patch).toEqual({ skills: ["第一项", " 第二项 "] });
});

it("clears a touched text list containing only blanks", () => {
  expect(getCustomAttributeFormPatch(() => true, [skills], { skills: ["", " \t"] })).toEqual({ skills: null });
});

it("omits untouched and disabled attributes entirely", () => {
  expect(getCustomAttributeFormPatch(() => false, [skills], { skills: ["a"] })).toBeUndefined();
  expect(getCustomAttributeFormPatch(() => true, [{ ...skills, enabled: false }], { skills: ["a"] })).toBeUndefined();
});
