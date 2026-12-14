import type { RpcErrorData } from "@admin/types/rpc-error";
import { CommonErrorCode } from "@iam/contracts-core";
import {
  DirectoryErrorCode,
  type SystemConfigSectionKey,
  type SystemConfigSectionRecord,
  UpdateSystemConfigSectionInputSchema,
} from "@iam/contracts-directory";
import type { z } from "zod";

export type RecoveryReason = "conflict" | "unconfirmed";
type FormStatus = { kind: "editing" | "saving" } | { kind: "recovery" | "reloading"; reason: RecoveryReason };

export function classifySystemConfigUpdateError(error: RpcErrorData | undefined) {
  const { serviceCode, httpStatus } = error ?? {};
  if (serviceCode === DirectoryErrorCode.SystemConfigVersionConflict) return "conflict";
  if (serviceCode === CommonErrorCode.BadRequest) return "position-unavailable";
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) return "rejected";
  return "unconfirmed";
}

export type ConfigFormState = {
  section: SystemConfigSectionRecord;
  revision: number;
  status: FormStatus;
};

export type ConfigFormEvent =
  | "save"
  | "reload"
  | "reload-failed"
  | ReturnType<typeof classifySystemConfigUpdateError>
  | { reconciled: SystemConfigSectionRecord };

export function transitionConfigForm(state: ConfigFormState, event: ConfigFormEvent): ConfigFormState {
  const { status } = state;
  if (typeof event === "object") {
    return { section: event.reconciled, revision: state.revision + 1, status: { kind: "editing" } };
  }
  switch (event) {
    case "save":
      return status.kind === "editing" ? { ...state, status: { kind: "saving" } } : state;
    case "conflict":
    case "unconfirmed":
      return status.kind === "saving" ? { ...state, status: { kind: "recovery", reason: event } } : state;
    case "rejected":
    case "position-unavailable":
      return status.kind === "saving" ? { ...state, status: { kind: "editing" } } : state;
    case "reload":
      return status.kind === "recovery" ? { ...state, status: { kind: "reloading", reason: status.reason } } : state;
    case "reload-failed":
      return status.kind === "reloading" ? { ...state, status: { kind: "recovery", reason: status.reason } } : state;
  }
}

export function configChanges(section: SystemConfigSectionRecord, values: Record<string, unknown> | undefined) {
  const dirty = values !== undefined && Object.entries(section.value).some(([name, value]) => values[name] !== value);
  const purveyor = section.sectionKey === "purveyor_registration" ? section.value : undefined;
  const smsTemplateEdited =
    purveyor !== undefined &&
    values !== undefined &&
    (values.welcomeSignName !== purveyor.welcomeSignName || values.portalUrl !== purveyor.portalUrl);

  return { dirty, smsTemplateEdited };
}

export function affectedConfigFields(sectionKey: SystemConfigSectionKey, changedValues: Record<string, unknown>) {
  const names = new Set(Object.keys(changedValues));
  if (sectionKey === "sms_challenge" && names.has("hourlyLimit")) {
    names.add("dailyLimit");
  }
  return names;
}

function fieldError(issue: z.core.$ZodIssue) {
  if (issue.code === "too_small") {
    return issue.origin === "string" ? "请输入此项" : `请输入不小于 ${issue.minimum} 的整数`;
  }
  if (issue.code === "too_big") {
    return issue.origin === "string" ? `请输入不超过 ${issue.maximum} 个字符` : `请输入不大于 ${issue.maximum} 的整数`;
  }
  if (issue.code === "invalid_type")
    return issue.expected === "number" || issue.expected === "int" ? "请输入整数" : "请填写此项";
  return issue.message;
}

export function validateConfigUpdate(section: SystemConfigSectionRecord, value: unknown) {
  const parsed = UpdateSystemConfigSectionInputSchema.safeParse({
    sectionKey: section.sectionKey,
    expectedVersion: section.version,
    value,
  });
  if (parsed.success) return parsed;
  const errors = new Map<string, string[]>();
  for (const issue of parsed.error.issues) {
    const name = issue.path[1];
    if (typeof name !== "string") continue;
    const list = errors.get(name) ?? [];
    list.push(fieldError(issue));
    errors.set(name, list);
  }
  return { success: false, errors } as const;
}
