import { getCustomAttributeFormPatch } from "@admin/components/custom-attributes/custom-attribute-form";
import type { CustomAttributeDefinition } from "@iam/contracts-core/custom-attributes";
import { expect, it } from "vitest";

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
  const form = { isFieldTouched: () => true };
  const patch = getCustomAttributeFormPatch(form, [skills], { skills: ["第一项", "", " \t\n", " 第二项 "] });
  expect(patch).toEqual({ skills: ["第一项", " 第二项 "] });
});

it("clears a touched text list containing only blanks", () => {
  const form = { isFieldTouched: () => true };
  expect(getCustomAttributeFormPatch(form, [skills], { skills: ["", " \t"] })).toEqual({ skills: null });
});
