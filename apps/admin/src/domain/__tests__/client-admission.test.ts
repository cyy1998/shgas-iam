import { type FilterExpression, UserDocumentFilterSchema } from "@iam/contracts-core/document-filter";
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
  validateDraft,
} from "../client-admission";

const account = { field: "username", op: "eq", value: "alice" } as const;
const group = (size: number) => ({ or: Array.from({ length: size }, () => account) });
const depth = (levels: number) =>
  Array.from({ length: levels - 1 }).reduce<FilterExpression>((not) => ({ not }), account);
const members = (count: number, distinct = count) =>
  ({ field: "username", op: "in", value: Array.from({ length: count }, (_, i) => `user-${i % distinct}`) }) as const;

it.each([
  ["children", 16, group(16), group(17)],
  ["depth", 8, depth(8), depth(9)],
  [
    "nodes",
    64,
    { and: [group(15), group(15), group(15), group(14)] },
    { and: [group(15), group(15), group(15), group(15)] },
  ],
  ["raw values", 500, members(500, 1), members(501, 1)],
  ["distinct values", 50, members(500, 50), members(500, 51)],
  ["string length", 128, { ...account, value: "a".repeat(128) }, { ...account, value: "a".repeat(129) }],
] as const)("uses the user filter contract at the %s limit", (_, limit, allowed, excessive) => {
  const accepted = UserDocumentFilterSchema.parse(allowed);
  expect(validateDraft(readDraft(allowed), userScope)).toEqual({ filter: accepted });
  expect(UserDocumentFilterSchema.safeParse(excessive).success).toBe(false);
  const result = validateDraft(readDraft(excessive), userScope);
  expect(result.filter).toBeUndefined();
  expect(result.issue?.message).toContain(String(limit));
});

it.each([
  [50, members(51)],
  [128, { ...account, value: "a".repeat(129) }],
] as const)("shows the %i limit even when an earlier condition is incomplete", (limit, excessive) => {
  const node = readDraft(excessive, 1);
  const { filter, issue } = validateDraft({ id: 0, kind: "or", children: [fieldDraft(userScope), node] }, userScope);
  expect(filter).toBeUndefined();
  expect(issue?.message).toContain(String(limit));
  expect(issue?.node).toBe(node);
});

it("locates an over-budget nested group even when the last condition is still empty", () => {
  const draft = readDraft({ not: group(16) });
  if (draft.kind !== "not") throw new Error("Expected a negation");
  const [nested] = draft.children;
  if (nested.kind !== "or") throw new Error("Expected a group");
  nested.children = appendDraftItem(nested.children, fieldDraft(userScope));
  const { filter, issue } = validateDraft(draft, userScope);
  expect(filter).toBeUndefined();
  expect(issue?.node).toBe(nested);
  expect(issue?.message).toContain("16");
  expect(nested.children).toHaveLength(17);
});

it("rejects operators, paths and values outside the current document scope", () => {
  const atEmployment = (where: FilterExpression) => ({ exists: { path: "employments", where } });
  for (const filter of [
    { field: "username", op: "containsAny", value: ["alice"] },
    { field: "userType", op: "eq", value: "invalid" },
    { field: "customAttributes.secret", op: "eq", value: "x" },
    atEmployment({ field: "roles", op: "in", value: ["reader"] }),
    atEmployment({ field: "isPrimary", op: "eq", value: "false" }),
    atEmployment({ exists: { path: "organization.path", where: { field: "distanceToTarget", op: "eq", value: -1 } } }),
    { exists: { path: "unknown", where: { field: "roles", op: "eq", value: "reader" } } },
  ] satisfies FilterExpression[]) {
    expect(UserDocumentFilterSchema.safeParse(filter).success).toBe(false);
    expect(validateDraft(readDraft(filter), userScope).filter).toBeUndefined();
  }
});

it("retains saved empty strings and duplicate draft entries until the submitted filter is normalized", () => {
  const draft = readDraft({ field: "mobile", op: "in", value: ["", "123", ""] });
  if (draft.kind !== "field") throw new Error("Expected a field comparison");
  expect(validateDraft(draft, userScope).filter).toEqual({ field: "mobile", op: "in", value: ["", "123"] });
  expect(draft.values.map(({ value }) => value)).toEqual(["", "123", ""]);
  const incomplete = { ...draft, values: appendDraftItem(draft.values, draftValue()) };
  expect(validateDraft(incomplete, userScope).filter).toBeUndefined();
});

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
  expect(validateDraft(draft, userScope).filter).toEqual({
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
  expect(validateDraft(fieldDraft(userScope), userScope).filter).toBeUndefined();
  expect(validateDraft(changeKind("exists:employments", userScope), userScope).filter).toBeUndefined();
  const invalid = readDraft({ not: { field: "subjectIdentifier", op: "eq", value: "bad" } });
  expect(validateDraft(invalid, userScope).filter).toBeUndefined();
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
  expect(validateDraft({ ...draft, values: edited }, userScope).filter).toEqual({
    field: "username",
    op: "in",
    value: ["b", "c", "new"],
  });
});
