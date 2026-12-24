import { apiClient } from "@admin/lib/api-client";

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
