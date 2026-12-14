import {
  classifyResponsibilityMutationError,
  isResponsibilityAccessLost,
  OrganizationResponsibilityMutationError,
  responsibilityTypeErrorMessage,
} from "@admin/domain/organization-responsibility";
import { apiClient } from "@admin/lib/api-client";
import { readRpcErrorData, readTrpcErrorData } from "@admin/lib/rpc-error";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs, inferRouterOutputs } from "@trpc/server";

type AdminOrganizationResponsibilityInputs = inferRouterInputs<AppRouter>["admin"]["organizationResponsibility"];
type AdminOrganizationResponsibilityOutputs = inferRouterOutputs<AppRouter>["admin"]["organizationResponsibility"];

export type OrganizationResponsibilityTypeView = AdminOrganizationResponsibilityOutputs["listTypes"][number];
export type OrganizationResponsibilityTypeCreateInput = AdminOrganizationResponsibilityInputs["createType"];
export type OrganizationResponsibilityTypeUpdateInput = AdminOrganizationResponsibilityInputs["updateType"];

export function listOrganizationResponsibilityTypes() {
  return apiClient.admin.organizationResponsibility.listTypes.query({});
}

export function createOrganizationResponsibilityType(input: OrganizationResponsibilityTypeCreateInput) {
  return runOrganizationResponsibilityTypeMutation(() =>
    apiClient.admin.organizationResponsibility.createType.mutate(input),
  );
}

export function updateOrganizationResponsibilityType(input: OrganizationResponsibilityTypeUpdateInput) {
  return runOrganizationResponsibilityTypeMutation(() =>
    apiClient.admin.organizationResponsibility.updateType.mutate(input),
  );
}

export function setOrganizationResponsibilityTypeEnabled(
  input: AdminOrganizationResponsibilityInputs["setTypeEnabled"],
) {
  return runOrganizationResponsibilityTypeMutation(() =>
    apiClient.admin.organizationResponsibility.setTypeEnabled.mutate(input),
  );
}

async function runOrganizationResponsibilityTypeMutation<T>(mutation: () => Promise<T>) {
  try {
    return await mutation();
  } catch (error) {
    throw new Error(responsibilityTypeErrorMessage(readRpcErrorData(error)), { cause: error });
  }
}

export type OrganizationResponsibilityAssignmentListInput = AdminOrganizationResponsibilityInputs["listAssignments"];
export type OrganizationResponsibilityAssignmentListResult = AdminOrganizationResponsibilityOutputs["listAssignments"];
export type OrganizationResponsibilityAssignmentSearchInput =
  AdminOrganizationResponsibilityInputs["searchAssignments"];
export type OrganizationResponsibilityAssignmentSearchResult =
  AdminOrganizationResponsibilityOutputs["searchAssignments"];
export type OrganizationResponsibilityAssignmentView =
  OrganizationResponsibilityAssignmentSearchResult["items"][number];
export type OrganizationResponsibilityAssignmentCreateInput = AdminOrganizationResponsibilityInputs["createAssignment"];
export type OrganizationResponsibilityAssignmentLifecycleInput =
  AdminOrganizationResponsibilityInputs["pauseAssignment"];

export function listOrganizationResponsibilityAssignments(input: OrganizationResponsibilityAssignmentListInput) {
  return apiClient.admin.organizationResponsibility.listAssignments.query(input);
}

export function searchOrganizationResponsibilityAssignments(input: OrganizationResponsibilityAssignmentSearchInput) {
  return apiClient.admin.organizationResponsibility.searchAssignments.query(input);
}

export function getOrganizationResponsibilityAssignment(
  input: AdminOrganizationResponsibilityInputs["detailAssignment"],
) {
  return apiClient.admin.organizationResponsibility.detailAssignment.query(input);
}

export function isOrganizationResponsibilityAccessLostError(error: unknown): boolean {
  return isResponsibilityAccessLost(readTrpcErrorData(error)?.httpStatus);
}

export async function createOrganizationResponsibilityAssignment(
  input: OrganizationResponsibilityAssignmentCreateInput,
) {
  return runOrganizationResponsibilityMutation(() =>
    apiClient.admin.organizationResponsibility.createAssignment.mutate(input),
  );
}

export async function pauseOrganizationResponsibilityAssignment(
  input: OrganizationResponsibilityAssignmentLifecycleInput,
) {
  return runOrganizationResponsibilityMutation(() =>
    apiClient.admin.organizationResponsibility.pauseAssignment.mutate(input),
  );
}

export async function resumeOrganizationResponsibilityAssignment(
  input: OrganizationResponsibilityAssignmentLifecycleInput,
) {
  return runOrganizationResponsibilityMutation(() =>
    apiClient.admin.organizationResponsibility.resumeAssignment.mutate(input),
  );
}

export async function endOrganizationResponsibilityAssignment(
  input: OrganizationResponsibilityAssignmentLifecycleInput,
) {
  return runOrganizationResponsibilityMutation(() =>
    apiClient.admin.organizationResponsibility.endAssignment.mutate(input),
  );
}

async function runOrganizationResponsibilityMutation<T>(mutation: () => Promise<T>) {
  try {
    return await mutation();
  } catch (error) {
    throw new OrganizationResponsibilityMutationError(
      classifyResponsibilityMutationError(readRpcErrorData(error)),
      error,
    );
  }
}
