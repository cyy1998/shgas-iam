import { apiClient } from "@admin/lib/api-client";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import type { inferRouterInputs } from "@trpc/server";

type Inputs = inferRouterInputs<AppRouter>["admin"]["customAttribute"];

export function listCustomAttributeDefinitions(entityType: Inputs["list"]["entityType"]) {
  return apiClient.admin.customAttribute.list.query({ entityType });
}

export function createCustomAttributeDefinition(input: Inputs["create"]) {
  return apiClient.admin.customAttribute.create.mutate(input);
}

export function updateCustomAttributeDefinition(input: Inputs["update"]) {
  return apiClient.admin.customAttribute.update.mutate(input);
}

export function setCustomAttributeDefinitionEnabled(input: Inputs["setEnabled"]) {
  return apiClient.admin.customAttribute.setEnabled.mutate(input);
}
