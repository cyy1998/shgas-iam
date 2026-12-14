import type { RpcErrorData } from "@admin/types/rpc-error";
import {
  CommonErrorCode,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCodeSchema,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";

const assignmentLifecycles = ["open", "ended", "all"] as const;
type OrganizationResponsibilityAssignmentLifecycle = (typeof assignmentLifecycles)[number];

export type AssignmentFilterValues = {
  targetOrganizationCode?: string;
  employmentId?: number;
  userText?: string;
  typeCode?: string;
  lifecycle?: OrganizationResponsibilityAssignmentLifecycle;
};

export type AssignmentFilters = AssignmentFilterValues & { lifecycle: OrganizationResponsibilityAssignmentLifecycle };

export type AssignmentListState = AssignmentFilters & {
  pageNum?: number;
  pageSize?: number;
};

export type OrganizationResponsibilityAssignmentState = AssignmentListState & {
  assignmentId: number | null;
};

const assignmentPath = "/organization-responsibilities/assignments";

function parsePositiveInteger(value: string | null) {
  if (value === null) return undefined;
  if (!/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

export function parseAssignmentState(search: string): OrganizationResponsibilityAssignmentState | null {
  const params = new URLSearchParams(search);
  const employmentId = parsePositiveInteger(params.get("employment"));
  const assignmentId = parsePositiveInteger(params.get("assignment"));
  const pageNum = parsePositiveInteger(params.get("page"));
  const pageSize = parsePositiveInteger(params.get("pageSize"));
  const typeCode = params.get("type");
  const userText = params.get("user")?.trim();
  const targetOrganizationCode = params.get("target");
  const requestedLifecycle = params.get("lifecycle") ?? "open";
  const lifecycle = assignmentLifecycles.find((value) => value === requestedLifecycle);

  if (
    employmentId === null ||
    assignmentId === null ||
    pageNum === null ||
    pageSize === null ||
    (pageSize !== undefined && pageSize > 100) ||
    (params.has("target") && !targetOrganizationCode) ||
    (userText !== undefined && userText.length > 128) ||
    (typeCode !== null && !OrganizationResponsibilityTypeCodeSchema.safeParse(typeCode).success) ||
    lifecycle === undefined
  ) {
    return null;
  }

  return {
    ...(targetOrganizationCode ? { targetOrganizationCode } : {}),
    ...(employmentId === undefined ? {} : { employmentId }),
    ...(userText ? { userText } : {}),
    ...(typeCode === null ? {} : { typeCode }),
    lifecycle,
    assignmentId: assignmentId ?? null,
    ...(pageNum === undefined ? {} : { pageNum }),
    ...(pageSize === undefined ? {} : { pageSize }),
  };
}

export function serializeAssignmentState(state: OrganizationResponsibilityAssignmentState) {
  const params = new URLSearchParams();
  if (state.targetOrganizationCode) {
    params.set("target", state.targetOrganizationCode);
  }
  if (state.employmentId) params.set("employment", String(state.employmentId));
  if (state.userText) params.set("user", state.userText);
  if (state.typeCode) params.set("type", state.typeCode);
  params.set("lifecycle", state.lifecycle);
  if (state.assignmentId) params.set("assignment", String(state.assignmentId));
  if (state.pageNum && state.pageNum !== 1) params.set("page", String(state.pageNum));
  if (state.pageSize && state.pageSize !== 20) params.set("pageSize", String(state.pageSize));
  return `${assignmentPath}?${params.toString()}`;
}

export function buildAssignmentSearchQuery(filters: AssignmentFilters, pageSize: number) {
  const { targetOrganizationCode, employmentId, userText, typeCode, lifecycle } = filters;
  return {
    ...(targetOrganizationCode ? { targetOrganizationCode } : {}),
    ...(employmentId ? { employmentId } : {}),
    ...(userText ? { userText } : {}),
    ...(typeCode ? { typeCode } : {}),
    lifecycle,
    pageSize,
  };
}

export function buildAssignmentListState(
  values: AssignmentFilterValues,
  fixedTarget: string | undefined,
  pageSize: number,
): AssignmentListState {
  const targetOrganizationCode = fixedTarget || values.targetOrganizationCode;
  const userText = values.userText?.trim();
  return {
    ...(targetOrganizationCode ? { targetOrganizationCode } : {}),
    ...(values.employmentId ? { employmentId: values.employmentId } : {}),
    ...(values.typeCode ? { typeCode: values.typeCode } : {}),
    ...(userText ? { userText } : {}),
    lifecycle: values.lifecycle ?? "open",
    pageNum: 1,
    pageSize,
  };
}

export function assignmentMatchesFilters(
  assignment: {
    targetOrganization: { orgCode: string };
    holder: { employmentId: number; user: { name: string; username: string } };
    type: { code: string };
    status: OrganizationResponsibilityAssignmentStatus;
  },
  filters: AssignmentFilters,
) {
  if (filters.targetOrganizationCode && assignment.targetOrganization.orgCode !== filters.targetOrganizationCode) {
    return false;
  }
  if (filters.employmentId && assignment.holder.employmentId !== filters.employmentId) {
    return false;
  }
  if (filters.typeCode && assignment.type.code !== filters.typeCode) return false;
  if (filters.userText) {
    const keyword = filters.userText.toLowerCase();
    if (
      !assignment.holder.user.name.toLowerCase().includes(keyword) &&
      !assignment.holder.user.username.toLowerCase().includes(keyword)
    )
      return false;
  }
  if (filters.lifecycle === "all") return true;
  const isOpen =
    assignment.status === OrganizationResponsibilityAssignmentStatus.Enable ||
    assignment.status === OrganizationResponsibilityAssignmentStatus.Pause;
  return filters.lifecycle === "open" ? isOpen : !isOpen;
}

const statusNames: Record<OrganizationResponsibilityAssignmentStatus, string> = {
  [OrganizationResponsibilityAssignmentStatus.Enable]: "启用",
  [OrganizationResponsibilityAssignmentStatus.Pause]: "暂停",
  [OrganizationResponsibilityAssignmentStatus.Disable]: "已结束",
};

export function formatOrganizationResponsibilityType(
  { code, name }: { code: string; name: string },
  { includeCode = true }: { includeCode?: boolean } = {},
) {
  return includeCode ? `${name}（${code}）` : name;
}

export function formatOrganizationResponsibilityStatus(status: OrganizationResponsibilityAssignmentStatus) {
  return statusNames[status];
}

export const organizationResponsibilityStatusColors = {
  [OrganizationResponsibilityAssignmentStatus.Enable]: "green",
  [OrganizationResponsibilityAssignmentStatus.Pause]: "gold",
  [OrganizationResponsibilityAssignmentStatus.Disable]: "default",
};

export function formatReference(label: string, isDelete: boolean) {
  return isDelete ? `${label}（已删除）` : label;
}

export function formatOrganizationPath(path: readonly { orgName: string; isDelete: boolean }[]) {
  return path.map((organization) => formatReference(organization.orgName, organization.isDelete)).join(" / ");
}

const typeMutationErrorMessages: Record<string, string> = {
  [CommonErrorCode.ValidationFailed]: "请检查责任类型参数",
  [CommonErrorCode.Forbidden]: "无权管理组织责任类型",
  [DirectoryErrorCode.OrganizationResponsibilityTypeNotFound]: "组织责任类型不存在",
  [DirectoryErrorCode.OrganizationResponsibilityTypeCodeDuplicate]: "组织责任类型编码已存在",
  [DirectoryErrorCode.OrganizationResponsibilityTypeHasOpenAssignments]: "此类型仍有开放任命，结束相关任命后才能停用",
  [DirectoryErrorCode.OrganizationResponsibilityTypeCardinalityConflict]: "同一目标组织存在多条开放任命，无法改为单人",
};

export function responsibilityTypeErrorMessage(data: RpcErrorData | undefined) {
  const code = data?.serviceCode;
  if (code !== undefined && Object.hasOwn(typeMutationErrorMessages, code)) return typeMutationErrorMessages[code];
  return data?.httpStatus === 409 ? "责任类型操作冲突，请刷新目录后重试" : "责任类型操作失败，请稍后重试";
}

export function isResponsibilityAccessLost(status: number | undefined) {
  return status !== undefined && [401, 403, 404].includes(status);
}

export const OrganizationResponsibilityMutationErrorKind = {
  Validation: "validation",
  NotFound: "not-found",
  HolderUnavailable: "holder-unavailable",
  TargetUnavailable: "target-unavailable",
  TypeUnavailable: "type-unavailable",
  NotOpen: "not-open",
  Duplicate: "duplicate",
  Cardinality: "cardinality",
  Unmanageable: "unmanageable",
  Forbidden: "forbidden",
  Internal: "internal",
  Network: "network",
} as const;

type OrganizationResponsibilityMutationErrorKindValue =
  (typeof OrganizationResponsibilityMutationErrorKind)[keyof typeof OrganizationResponsibilityMutationErrorKind];

export class OrganizationResponsibilityMutationError extends Error {
  readonly kind: OrganizationResponsibilityMutationErrorKindValue;

  constructor(kind: OrganizationResponsibilityMutationErrorKindValue, cause?: unknown) {
    super(getOrganizationResponsibilityMutationErrorMessage(kind));
    this.name = OrganizationResponsibilityMutationError.name;
    this.kind = kind;
    this.cause = cause;
  }
}

export function classifyResponsibilityMutationError(
  data: RpcErrorData | undefined,
): OrganizationResponsibilityMutationErrorKindValue {
  const serviceCode = data?.serviceCode;
  if (serviceCode === CommonErrorCode.ValidationFailed) return OrganizationResponsibilityMutationErrorKind.Validation;
  if (
    serviceCode === DirectoryErrorCode.OrganizationResponsibilityAssignmentNotFound ||
    serviceCode === DirectoryErrorCode.EmploymentNotFound ||
    serviceCode === DirectoryErrorCode.OrganizationNotFound
  ) {
    return OrganizationResponsibilityMutationErrorKind.NotFound;
  }
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityHolderEmploymentUnavailable)
    return OrganizationResponsibilityMutationErrorKind.HolderUnavailable;
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityTargetOrganizationUnavailable)
    return OrganizationResponsibilityMutationErrorKind.TargetUnavailable;
  if (
    serviceCode === DirectoryErrorCode.OrganizationResponsibilityTypeUnavailable ||
    serviceCode === DirectoryErrorCode.OrganizationResponsibilityTypeNotFound
  )
    return OrganizationResponsibilityMutationErrorKind.TypeUnavailable;
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityAssignmentNotOpen)
    return OrganizationResponsibilityMutationErrorKind.NotOpen;
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityAssignmentDuplicateOpen)
    return OrganizationResponsibilityMutationErrorKind.Duplicate;
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityAssignmentCardinalityConflict)
    return OrganizationResponsibilityMutationErrorKind.Cardinality;
  if (serviceCode === DirectoryErrorCode.OrganizationResponsibilityAssignmentUnmanageableConflict)
    return OrganizationResponsibilityMutationErrorKind.Unmanageable;
  if (serviceCode === CommonErrorCode.Forbidden) return OrganizationResponsibilityMutationErrorKind.Forbidden;
  return data === undefined
    ? OrganizationResponsibilityMutationErrorKind.Network
    : OrganizationResponsibilityMutationErrorKind.Internal;
}

function getOrganizationResponsibilityMutationErrorMessage(kind: OrganizationResponsibilityMutationErrorKindValue) {
  const messages: Record<OrganizationResponsibilityMutationErrorKindValue, string> = {
    [OrganizationResponsibilityMutationErrorKind.Validation]: "请检查责任任命参数",
    [OrganizationResponsibilityMutationErrorKind.NotFound]: "责任任命或关联对象不存在",
    [OrganizationResponsibilityMutationErrorKind.HolderUnavailable]: "责任持有任职当前不可用",
    [OrganizationResponsibilityMutationErrorKind.TargetUnavailable]: "责任目标组织当前不可用",
    [OrganizationResponsibilityMutationErrorKind.TypeUnavailable]: "责任类型未启用或不存在，请重新选择",
    [OrganizationResponsibilityMutationErrorKind.NotOpen]: "责任任命已结束",
    [OrganizationResponsibilityMutationErrorKind.Duplicate]: "同一任职已持有该责任",
    [OrganizationResponsibilityMutationErrorKind.Cardinality]: "目标组织的责任已达到基数上限",
    [OrganizationResponsibilityMutationErrorKind.Unmanageable]:
      "责任槽位已占用；如果当前列表没有可管理记录，请联系完整管理员",
    [OrganizationResponsibilityMutationErrorKind.Forbidden]: "无权管理组织责任任命",
    [OrganizationResponsibilityMutationErrorKind.Internal]: "责任任命服务异常，已刷新权威状态",
    [OrganizationResponsibilityMutationErrorKind.Network]: "网络连接失败，已刷新权威状态",
  };
  return messages[kind];
}
