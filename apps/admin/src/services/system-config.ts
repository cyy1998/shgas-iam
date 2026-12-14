import { classifySystemConfigUpdateError } from "@admin/domain/system-config";
import { apiClient } from "@admin/lib/api-client";
import { readTrpcErrorData } from "@admin/lib/rpc-error";
import type { UpdateSystemConfigSectionInput } from "@iam/contracts-directory";

const systemConfig = apiClient.admin.systemConfig;

export function listSystemConfigSections(signal?: AbortSignal) {
  return systemConfig.list.query({}, { signal });
}

export async function updateSystemConfigSection(input: UpdateSystemConfigSectionInput) {
  try {
    const result = await systemConfig.update.mutate(input);
    return { ok: true, ...result } as const;
  } catch (error) {
    return { ok: false, failure: classifySystemConfigUpdateError(readTrpcErrorData(error)) } as const;
  }
}
