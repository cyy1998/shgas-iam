import { isDelegationWriteUnconfirmed } from "@admin/domain/delegation";
import { apiClient } from "@admin/lib/api-client";
import { readTrpcErrorData } from "@admin/lib/rpc-error";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

type Inputs = inferRouterInputs<AppRouter>["admin"]["delegation"];
type Outputs = inferRouterOutputs<AppRouter>["admin"]["delegation"];
export type DelegationVo = Outputs["search"][number];
export type DelegationCreateInput = Inputs["create"];
export type DelegationUpdateInput = Inputs["update"]["data"];
export type DelegationSearchInput = Inputs["search"];
export type DelegationSelectorInput = Inputs["selectUsers"];

export class DelegationWriteUnconfirmedError extends Error {
  constructor(cause: unknown) {
    super("操作结果尚未确认，请刷新核对后再决定下一步，勿重复提交", { cause });
  }
}

async function write<T>(operation: () => Promise<T>) {
  try {
    return await operation();
  } catch (error) {
    const status = readTrpcErrorData(error)?.httpStatus;
    if (!isDelegationWriteUnconfirmed(status)) throw error;
    throw new DelegationWriteUnconfirmedError(error);
  }
}

export function searchDelegations(input: DelegationSearchInput = {}) {
  return apiClient.admin.delegation.search.query(input);
}
export function createDelegation(input: DelegationCreateInput) {
  return write(() => apiClient.admin.delegation.create.mutate(input));
}
export function updateDelegation(id: number, data: DelegationUpdateInput) {
  return write(() => apiClient.admin.delegation.update.mutate({ id, data }));
}
export function selectDelegationUsers(input: DelegationSelectorInput) {
  return apiClient.admin.delegation.selectUsers.query(input);
}
export function selectDelegationClients(input: DelegationSelectorInput) {
  return apiClient.admin.delegation.selectClients.query(input);
}
export function selectDelegationOrganizations(input: DelegationSelectorInput) {
  return apiClient.admin.delegation.selectOrganizations.query(input);
}
