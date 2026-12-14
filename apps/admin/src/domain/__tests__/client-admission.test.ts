import { expect, it } from "vitest";
import {
  appendDraftItem,
  buildUserScope,
  changeKind,
  classifyAdmissionFailure,
  draftValue,
  fieldDraft,
  operators,
  readDraft,
  userScope,
  writeFilter,
} from "../client-admission";

it("preserves nested conditions and removes repeated members without dropping false", () => {
  const draft = readDraft({
    exists: {
      path: "employments",
      where: {
        and: [
          { field: "isPrimary", op: "eq", value: false },
          { field: "roles", op: "containsAny", value: ["admin", "admin", "reader"] },
        ],
      },
    },
  });
  expect(writeFilter(draft, userScope)).toEqual({
    exists: {
      path: "employments",
      where: {
        and: [
          { field: "isPrimary", op: "eq", value: false },
          { field: "roles", op: "containsAny", value: ["admin", "reader"] },
        ],
      },
    },
  });
  expect(operators(userScope.collections.employments.scope, "roles").map(({ value }) => value)).toEqual([
    "containsAny",
    "containsAll",
  ]);
});

it("leaves incomplete drafts and invalid identifiers unsavable", () => {
  expect(writeFilter(fieldDraft(userScope), userScope)).toBeUndefined();
  expect(writeFilter(changeKind("exists:employments", userScope), userScope)).toBeUndefined();
  const invalid = readDraft({ not: { field: "subjectIdentifier", op: "eq", value: "bad" } });
  expect(writeFilter(invalid, userScope)).toBeUndefined();
  const scope = buildUserScope([{ code: "lead", name: "负责人" }]);
  const responsibility = scope.collections.employments.scope.collections.responsibilities.scope;
  expect(responsibility.fields["type.code"].options).toEqual([{ label: "负责人（lead）", value: "lead" }]);
});

it.each([
  [422, "invalid-input"],
  [409, "rejected"],
  [429, "unavailable"],
  [503, "unavailable"],
  [500, "unknown"],
  [undefined, "unknown"],
] as const)("classifies admission failure %s as %s", (status, expected) => {
  expect(classifyAdmissionFailure(status)).toBe(expected);
});

it("keeps the remaining values independently editable after one is removed and another added", () => {
  const draft = readDraft({ field: "username", op: "in", value: ["a", "b", "c"] });
  if (draft.kind !== "field") throw new Error("Expected a field comparison");
  const values = appendDraftItem(draft.values.slice(1), draftValue("d"));
  const added = values.at(-1);
  const edited = values.map((item) => (item.id === added?.id ? { ...item, value: "new" } : item));
  expect(writeFilter({ ...draft, values: edited }, userScope)).toEqual({
    field: "username",
    op: "in",
    value: ["b", "c", "new"],
  });
});
