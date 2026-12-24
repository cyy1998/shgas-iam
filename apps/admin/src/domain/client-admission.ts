import { getUserStatusOptions, getUserTypeOptions, OrganizationLevel, OrganizationType } from "@iam/contracts-core";
import {
  FILTER_MAX_CHILDREN,
  FILTER_MAX_DEPTH,
  FILTER_MAX_IN_VALUES,
  FILTER_MAX_NODES,
  FILTER_MAX_RAW_VALUES,
  FILTER_MAX_STRING_LENGTH,
  type FilterCondition,
  type FilterExpression,
  type FilterIssue,
  type FilterScalarValue,
  filterIssues,
  type SearchScope,
  type UserDocumentFilter,
  UserDocumentFilterSchema,
  userDocumentFilterScope,
} from "@iam/contracts-core/document-filter";

export type AdmissionReferenceKind = "organization" | "position" | "role";
export type ConditionValue = FilterScalarValue;
export type ConditionField = {
  label: string;
  options?: { label: string; value: ConditionValue }[];
  reference?: AdmissionReferenceKind;
  nullable?: boolean;
  integer?: boolean;
  validationMessage?: string;
};

const organizationTypes = Object.values(OrganizationType).map((value) => ({ label: value, value }));
const organizationLevels = [
  OrganizationLevel.One,
  OrganizationLevel.Two,
  OrganizationLevel.Three,
  OrganizationLevel.Four,
  OrganizationLevel.Five,
].map((value) => ({ label: String(value), value }));

const organizationFields = {
  code: { label: "组织编码", reference: "organization" },
  name: { label: "组织名称" },
  type: { label: "组织类型", options: organizationTypes },
} satisfies Record<string, ConditionField>;

const pathFields = {
  code: { ...organizationFields.code, label: "路径组织编码" },
  name: { ...organizationFields.name, label: "路径组织名称" },
  type: { ...organizationFields.type, label: "路径组织类型" },
  level: { label: "路径组织层级", options: organizationLevels },
  distanceToTarget: { label: "到目标组织的距离", integer: true },
} satisfies Record<string, ConditionField>;

export type ConditionScope = {
  search: SearchScope;
  fields: Record<string, ConditionField>;
  collections: Record<string, { label: string; scope: ConditionScope; hint?: string }>;
};

function collectionScope(search: SearchScope, path: string) {
  const collection = search.collectionByPath.get(path);
  if (!collection) throw new Error(`Unknown admission collection: ${path}`);
  return collection.scope;
}

const employmentSearch = collectionScope(userDocumentFilterScope, "employments");
const responsibilitySearch = collectionScope(employmentSearch, "responsibilities");

export function buildUserScope(responsibilityTypes: readonly { code: string; name: string }[] = []): ConditionScope {
  const responsibilityScope: ConditionScope = {
    search: responsibilitySearch,
    fields: {
      "type.code": {
        label: "责任类型编码",
        options: responsibilityTypes.map(({ code, name }) => ({ label: `${name}（${code}）`, value: code })),
        validationMessage: "请输入有效的责任类型编码。",
      },
      "type.name": { label: "责任类型名称" },
      "targetOrganization.code": { ...organizationFields.code, label: "责任目标组织编码" },
      "targetOrganization.name": { ...organizationFields.name, label: "责任目标组织名称" },
      "targetOrganization.type": { ...organizationFields.type, label: "责任目标组织类型" },
    },
    collections: {
      "targetOrganization.path": {
        label: "存在满足条件的责任目标组织路径节点",
        scope: {
          search: collectionScope(responsibilitySearch, "targetOrganization.path"),
          fields: pathFields,
          collections: {},
        },
        hint: "条件匹配同一个路径节点。按路径组织编码匹配时，包含该组织自身及其后代。",
      },
    },
  };

  const employmentScope: ConditionScope = {
    search: employmentSearch,
    fields: {
      isPrimary: {
        label: "是否主任职",
        options: [
          { label: "是", value: true },
          { label: "否", value: false },
        ],
      },
      "organization.code": organizationFields.code,
      "organization.name": organizationFields.name,
      "organization.type": organizationFields.type,
      "position.code": { label: "岗位编码", reference: "position" },
      "position.name": { label: "岗位名称" },
      roles: { label: "角色编码", reference: "role" },
    },
    collections: {
      "organization.path": {
        label: "存在满足条件的任职组织路径节点",
        scope: { search: collectionScope(employmentSearch, "organization.path"), fields: pathFields, collections: {} },
        hint: "条件匹配同一个路径节点。按路径组织编码匹配时，包含该组织自身及其后代。",
      },
      responsibilities: {
        label: "存在满足条件的组织责任",
        scope: responsibilityScope,
        hint: "组内所有条件针对同一项组织责任。",
      },
    },
  };

  return {
    search: userDocumentFilterScope,
    fields: {
      userType: { label: "用户类型", options: getUserTypeOptions() },
      subjectIdentifier: {
        label: "主体标识",
        validationMessage: "请输入有效的主体标识（UUID）。",
      },
      username: { label: "账号" },
      name: { label: "姓名" },
      mobile: { label: "手机号", nullable: true },
      wxId: { label: "微信 ID", nullable: true },
      status: { label: "用户状态", options: getUserStatusOptions() },
    },
    collections: {
      employments: {
        label: "存在满足条件的有效任职",
        scope: employmentScope,
        hint: "组内所有条件针对同一条有效任职。没有有效任职时，本条件为假，外层排除后可为真。",
      },
    },
  };
}

export const userScope = buildUserScope();

const operatorLabels = {
  eq: "等于",
  in: "属于集合",
  containsAny: "包含任一",
  containsAll: "包含全部",
};
type Operator = FilterCondition["op"];
export type ConditionKind = "field" | "and" | "or" | "not" | `exists:${string}`;

type DraftValue = { id: number; value: ConditionValue | undefined };
export type ConditionDraft = { id: number } & (
  | { kind: "field"; field: string; op: Operator; values: DraftValue[] }
  | { kind: "and" | "or" | "not"; children: ConditionDraft[] }
  | { kind: "exists"; path: string; child: ConditionDraft }
);

export function appendDraftItem<T extends { id: number }>(siblings: readonly T[], item: T): T[] {
  const id = (siblings.at(-1)?.id ?? -1) + 1;
  return [...siblings, { ...item, id }];
}

export function draftValue(value?: ConditionValue, id = 0): DraftValue {
  return { id, value };
}

export function operators(scope: ConditionScope, field: string): { label: string; value: Operator }[] {
  const allowed = scope.search.comparableByPath.get(field)?.operators ?? [];
  return allowed.map((value) => ({ value, label: operatorLabels[value] }));
}

export function fieldDraft(scope: ConditionScope, field = Object.keys(scope.fields)[0]): ConditionDraft {
  if (field === undefined) throw new Error("Missing admission condition fields");
  return { id: 0, kind: "field", field, op: operators(scope, field)[0].value, values: [draftValue()] };
}

export function changeKind(kind: ConditionKind, scope: ConditionScope): ConditionDraft {
  switch (kind) {
    case "field":
      return fieldDraft(scope);
    case "and":
    case "or":
    case "not":
      return { id: 0, kind, children: [fieldDraft(scope)] };
    default: {
      const path = kind.slice("exists:".length);
      const collection = scope.collections[path];
      if (!collection) throw new Error("Missing admission collection scope");
      return { id: 0, kind: "exists", path, child: fieldDraft(collection.scope) };
    }
  }
}

export function readDraft(filter: FilterExpression, id = 0): ConditionDraft {
  if ("and" in filter) return { id, kind: "and", children: filter.and.map(readDraft) };
  if ("or" in filter) return { id, kind: "or", children: filter.or.map(readDraft) };
  if ("not" in filter) return { id, kind: "not", children: [readDraft(filter.not)] };
  if ("exists" in filter)
    return { id, kind: "exists", path: filter.exists.path, child: readDraft(filter.exists.where) };
  const { field, op, value } = filter;
  return { id, kind: "field", field, op, values: (op === "eq" ? [value] : value).map(draftValue) };
}

function rawDraftExpression(draft: ConditionDraft): unknown {
  switch (draft.kind) {
    case "field": {
      const { field, op, values } = draft;
      if (op === "eq" && values.length !== 1) return undefined;
      return { field, op, value: op === "eq" ? values[0].value : values.map(({ value }) => value) };
    }
    case "exists":
      return { exists: { path: draft.path, where: rawDraftExpression(draft.child) } };
    case "not":
      return draft.children.length === 1 ? { not: rawDraftExpression(draft.children[0]) } : undefined;
    default:
      return { [draft.kind]: draft.children.map(rawDraftExpression) };
  }
}

export type ConditionIssue = { node: ConditionDraft; message: string };

const limitMessages = {
  depth: `准入条件最多嵌套 ${FILTER_MAX_DEPTH} 层。`,
  nodes: `准入条件最多包含 ${FILTER_MAX_NODES} 个节点（含分组）。`,
  children: `每组最多包含 ${FILTER_MAX_CHILDREN} 个子条件。`,
  raw: `每个集合最多填写 ${FILTER_MAX_RAW_VALUES} 个值（含重复值）。`,
  distinct: `每个集合最多包含 ${FILTER_MAX_IN_VALUES} 个不同的值。`,
} satisfies Record<NonNullable<FilterIssue["limit"]>, string>;

function conditionIssue(
  draft: ConditionDraft,
  scope: ConditionScope,
  { path, limit }: FilterIssue,
): ConditionIssue | undefined {
  let node = draft;
  for (const step of path) {
    if (node.kind === "exists" && step === "exists") {
      const collection = scope.collections[node.path];
      if (!collection?.scope) return { node, message: "请选择有效的集合。" };
      scope = collection.scope;
      node = node.child;
    } else if (node.kind === "not" && step === "not") {
      node = node.children[0];
    } else if ((node.kind === "and" || node.kind === "or") && typeof step === "number") {
      node = node.children[step];
    }
  }
  if (limit) return { node, message: limitMessages[limit] };
  if (node.kind !== "field") return undefined;
  const field = scope.fields[node.field];
  if (!field) return { node, message: "请选择有效的字段。" };
  if (path.at(-1) === "op") return { node, message: "运算符与所选字段不匹配。" };
  if (node.values.some(({ value }) => value === undefined)) return undefined;
  if (node.values.some(({ value }) => typeof value === "string" && value.length > FILTER_MAX_STRING_LENGTH)) {
    return { node, message: `条件值最多包含 ${FILTER_MAX_STRING_LENGTH} 个字符。` };
  }
  return { node, message: field.validationMessage ?? `请输入有效的${field.label}。` };
}

type DraftValidation = { filter: UserDocumentFilter; issue?: never } | { filter: undefined; issue?: ConditionIssue };

export function validateDraft(draft: ConditionDraft, scope: ConditionScope): DraftValidation {
  const result = UserDocumentFilterSchema.safeParse(rawDraftExpression(draft));
  if (result.success) return { filter: result.data };
  for (const error of filterIssues(result.error.issues)) {
    const issue = conditionIssue(draft, scope, error);
    if (issue) return { filter: undefined, issue };
  }
  return { filter: undefined };
}

export function classifyAdmissionFailure(status: number | undefined) {
  if (status === 400 || status === 422) return "invalid-input";
  if (status === 401 || status === 403 || status === 404 || status === 409) return "rejected";
  if (status === 429 || status === 503) return "unavailable";
  return "unknown";
}
