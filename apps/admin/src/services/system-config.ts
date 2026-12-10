import { apiClient } from "@admin/lib/api-client";
import { readTrpcErrorData } from "@admin/lib/rpc-error";
import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

const systemConfig = apiClient.admin.systemConfig;

export type SystemConfigSection = inferRouterOutputs<AppRouter>["admin"]["systemConfig"]["list"][number];
type UpdateSystemConfigInput = inferRouterInputs<AppRouter>["admin"]["systemConfig"]["update"];

export function listSystemConfigSections(signal?: AbortSignal) {
  return systemConfig.list.query({}, { signal });
}

export function updateSystemConfigSection(input: UpdateSystemConfigInput) {
  return systemConfig.update.mutate(input);
}

export function classifySystemConfigUpdateError(error: unknown) {
  const { serviceCode, httpStatus } = readTrpcErrorData(error) ?? {};
  if (serviceCode === DirectoryErrorCode.SystemConfigVersionConflict) return "conflict";
  if (serviceCode === CommonErrorCode.BadRequest) return "position-unavailable";
  if (httpStatus !== undefined && httpStatus >= 400 && httpStatus < 500) return "rejected";
  return "unconfirmed";
}
