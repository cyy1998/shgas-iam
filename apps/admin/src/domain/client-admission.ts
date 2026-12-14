import {
  getUserStatusOptions,
  getUserTypeOptions,
  OrganizationLevel,
  OrganizationResponsibilityTypeCodeSchema,
  OrganizationType,
  UserDocumentSchema,
} from "@iam/contracts-core";

export type AdmissionReferenceKind = "organization" | "position" | "role";
export type ConditionValue = string | number | boolean;
export type ConditionField = {
  label: string;
  options?: { label: string; value: ConditionValue }[];
  reference?: AdmissionReferenceKind;
  collection?: boolean;
  nullable?: boolean;
  integer?: boolean;
  validate?: (value: ConditionValue) => boolean;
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
  fields: Record<string, ConditionField>;
  collections: Record<string, { label: string; scope: ConditionScope; hint?: string }>;
};

const pathScope: ConditionScope = { fields: pathFields, collections: {} };

export function buildUserScope(responsibilityTypes: readonly { code: string; name: string }[] = []): ConditionScope {
  const responsibilityScope: ConditionScope = {
    fields: {
      "type.code": {
        label: "责任类型编码",
        options: responsibilityTypes.map(({ code, name }) => ({ label: `${name}（${code}）`, value: code })),
        validate: (value) => OrganizationResponsibilityTypeCodeSchema.safeParse(value).success,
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
        scope: pathScope,
        hint: "条件匹配同一个路径节点。按路径组织编码匹配时，包含该组织自身及其后代。",
      },
    },
  };

  const employmentScope: ConditionScope = {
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
      roles: { label: "角色编码", reference: "role", collection: true },
    },
    collections: {
      "organization.path": {
        label: "存在满足条件的任职组织路径节点",
        scope: pathScope,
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
    fields: {
      userType: { label: "用户类型", options: getUserTypeOptions() },
      subjectIdentifier: {
        label: "主体标识",
        validate: (value) => UserDocumentSchema.shape.subjectIdentifier.safeParse(value).success,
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
type Operator = keyof typeof operatorLabels;
export type ConditionKind = "field" | "and" | "or" | "not" | `exists:${string}`;

type DraftValue = { id: number; value: ConditionValue | undefined };
export type ConditionDraft = { id: number } & (
  | { kind: "field"; field: string; op: Operator; values: DraftValue[] }
  | { kind: "and" | "or" | "not"; children: ConditionDraft[] }
  | { kind: "exists"; path: string; child: ConditionDraft }
);

type Filter =
  | {
      field: string;
      op: Operator;
      value: ConditionValue | ConditionValue[];
    }
  | { and: Filter[] }
  | { or: Filter[] }
  | { not: Filter }
  | { exists: { path: string; where: Filter } };

export function appendDraftItem<T extends { id: number }>(siblings: readonly T[], item: T): T[] {
  const id = (siblings.at(-1)?.id ?? -1) + 1;
  return [...siblings, { ...item, id }];
}

export function draftValue(value?: ConditionValue, id = 0): DraftValue {
  return { id, value };
}

export function operators(scope: ConditionScope, field: string): { label: string; value: Operator }[] {
  const allowed: Operator[] = scope.fields[field]?.collection ? ["containsAny", "containsAll"] : ["eq", "in"];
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

export function readDraft(filter: Filter, id = 0): ConditionDraft {
  if ("and" in filter) return { id, kind: "and", children: filter.and.map(readDraft) };
  if ("or" in filter) return { id, kind: "or", children: filter.or.map(readDraft) };
  if ("not" in filter) return { id, kind: "not", children: [readDraft(filter.not)] };
  if ("exists" in filter)
    return { id, kind: "exists", path: filter.exists.path, child: readDraft(filter.exists.where) };
  const { field, op, value } = filter;
  return { id, kind: "field", field, op, values: (Array.isArray(value) ? value : [value]).map(draftValue) };
}

export function writeFilter(draft: ConditionDraft, scope: ConditionScope): Filter | undefined {
  if (draft.kind === "field") {
    const field = scope.fields[draft.field];
    const values = draft.values.map(({ value }) => value);
    if (
      !field ||
      values.length === 0 ||
      !values.every(
        (value): value is ConditionValue => value !== undefined && value !== "" && (field.validate?.(value) ?? true),
      )
    )
      return undefined;
    const value = draft.op === "eq" ? values[0] : [...new Set(values)];
    return value === undefined ? undefined : { field: draft.field, op: draft.op, value };
  }
  if (draft.kind === "exists") {
    const collection = scope.collections[draft.path];
    const where = collection && writeFilter(draft.child, collection.scope);
    return where && { exists: { path: draft.path, where } };
  }
  const children = draft.children.map((child) => writeFilter(child, scope));
  if (children.length === 0 || !children.every((child) => child !== undefined)) return undefined;
  if (draft.kind === "not") return children[0] && { not: children[0] };
  return draft.kind === "and" ? { and: children } : { or: children };
}

export function classifyAdmissionFailure(status: number | undefined) {
  if (status === 400 || status === 422) return "invalid-input";
  if (status === 401 || status === 403 || status === 404 || status === 409) return "rejected";
  if (status === 429 || status === 503) return "unavailable";
  return "unknown";
}
