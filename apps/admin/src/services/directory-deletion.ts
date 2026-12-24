import { apiClient } from "@admin/lib/api-client";
import { readRpcErrorData } from "@admin/lib/rpc-error";
import { DirectoryErrorCode } from "@iam/contracts-directory";

export type DeletionTarget = { kind: "organization" | "position"; id: number; code: string; name: string };

export function previewDeletion({ kind, id: targetId, code }: DeletionTarget) {
  return kind === "organization"
    ? apiClient.admin.organization.previewDelete.query({ orgCode: code, targetId })
    : apiClient.admin.position.previewDelete.query({ posCode: code, targetId });
}

export type DeletionPreview = Awaited<ReturnType<typeof previewDeletion>>;

export function confirmDeletion({ kind, id: targetId, code }: DeletionTarget, version: string) {
  return kind === "organization"
    ? apiClient.admin.organization.confirmDelete.mutate({ orgCode: code, targetId, version })
    : apiClient.admin.position.confirmDelete.mutate({ posCode: code, targetId, version });
}

export function deletionFailure(error: unknown, stage: "preview" | "confirm") {
  const { httpStatus, serviceCode } = readRpcErrorData(error) ?? {};
  if (httpStatus === 403) {
    return { state: "invalidated", message: "当前权限不足，请刷新列表后核对管理范围。" } as const;
  }
  if (httpStatus === 404 || (stage === "preview" && serviceCode === DirectoryErrorCode.DeletionPreviewExpired)) {
    return { state: "invalidated", message: "原对象已不存在或编码已被复用，请刷新列表后重新选择。" } as const;
  }
  return { state: "error", message: error instanceof Error ? error.message : "操作失败，请重新预览。" } as const;
}
