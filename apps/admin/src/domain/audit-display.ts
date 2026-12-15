import type { AuditActorType, AuditOutcome } from "@iam/contracts-directory/audit";

export { auditActionOptions, getAuditActionLabel as getActionLabel } from "@iam/contracts-directory";

export const actorTypeLabels: Record<string, string> = {
  admin: "管理员",
  user: "用户",
  client: "客户端",
  system: "系统",
  anonymous: "匿名",
};

export const targetTypeLabels: Record<string, string> = {
  user: "用户",
  employment: "任职",
  organization: "组织",
  position: "职位",
  client: "应用",
  role: "角色",
  delegation: "权限委派",
  mobile: "手机号",
  principal_session: "Principal Session",
  client_session: "应用会话",
  organization_responsibility_type: "组织责任类型",
  organization_responsibility_assignment: "组织责任任命",
  custom_attribute_definition: "自定义属性定义",
  system_config: "系统配置",
};

export const outcomeLabels: Record<string, string> = {
  success: "成功",
  failure: "失败",
};

type AuditDisplayRow = {
  actorUsername: string | null;
  actorUserId: number | null;
  actorClientCode: string | null;
  actorSystemKey: string | null;
  actorType: AuditActorType;
  targetCode: string | null;
  targetId: number | null;
  targetType: string;
  details: Record<string, unknown> | null;
};

function readString(details: Record<string, unknown>, keys: string[]) {
  for (const key of keys) {
    const value = details[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return null;
}

function getActorCode(row: AuditDisplayRow) {
  if (row.actorUsername) return row.actorUsername;
  if (row.actorUserId) return `#${row.actorUserId}`;
  if (row.actorClientCode) return row.actorClientCode;
  if (row.actorSystemKey) return row.actorSystemKey;
  return "—";
}

export function getActorDisplay(row: AuditDisplayRow) {
  const details = row.details ?? {};
  return {
    code: getActorCode(row),
    name: readString(details, ["actorName"]),
    typeLabel: actorTypeLabels[row.actorType] ?? row.actorType,
  };
}

function getTargetCode(row: AuditDisplayRow) {
  if (row.targetCode) return row.targetCode;
  if (row.targetId) return `#${row.targetId}`;
  return "—";
}

export function getTargetDisplay(row: AuditDisplayRow) {
  const details = row.details ?? {};
  return {
    code: getTargetCode(row),
    name: readString(details, [
      "targetName",
      "userName",
      "clientName",
      "roleName",
      "orgName",
      "posName",
      "purveyorName",
      "contactName",
    ]),
    typeLabel: targetTypeLabels[row.targetType] ?? row.targetType,
  };
}

function trimValue(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function compactConditions<T extends object>(conditions: T): Partial<T> {
  return Object.fromEntries(Object.entries(conditions).filter(([, value]) => value !== undefined)) as Partial<T>;
}

export function buildConditions<T extends object>(params: Record<string, unknown>, fixedConditions: T) {
  const range = params.eventTimeRange;
  const [from, to] = Array.isArray(range) ? range : [];
  const actions = Array.isArray(params.actions)
    ? params.actions.filter((value): value is string => typeof value === "string")
    : undefined;

  return compactConditions({
    actions: actions && actions.length > 0 ? actions : undefined,
    outcome: trimValue(params.outcome) as AuditOutcome | undefined,
    actorType: trimValue(params.actorType) as AuditActorType | undefined,
    actorKeyword: trimValue(params.actorKeyword),
    targetType: trimValue(params.targetType),
    targetKeyword: trimValue(params.targetKeyword),
    requestId: trimValue(params.requestId),
    traceId: trimValue(params.traceId),
    eventTimeFrom: from ? new Date(String(from)) : undefined,
    eventTimeTo: to ? new Date(String(to)) : undefined,
    ...fixedConditions,
  });
}
