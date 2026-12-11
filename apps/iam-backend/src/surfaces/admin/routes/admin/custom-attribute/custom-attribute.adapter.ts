import type {
  CustomAttributeDefinitionCommands,
  CustomAttributeDefinitionQueries,
} from "@backend/directory/custom-attribute/admin";
import {
  DefinitionCreateInputSchema,
  DefinitionListInputSchema,
  DefinitionSetEnabledInputSchema,
  DefinitionUpdateInputSchema,
} from "@backend/directory/custom-attribute/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";

export function createCustomAttributeAdapter(
  service: CustomAttributeDefinitionCommands & CustomAttributeDefinitionQueries,
) {
  const list = defineAdminApiQueryOperation({
    operationId: "admin.customAttribute.list",
    input: DefinitionListInputSchema,

    handler: ({ entityType }) => service.list(entityType),
  });
  const create = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.create",
    input: DefinitionCreateInputSchema,

    handler: (input, { auditContext }) => service.create(input, auditContext),
  });
  const update = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.update",
    input: DefinitionUpdateInputSchema,

    handler: (input, { auditContext }) => service.update(input, auditContext),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.setEnabled",
    input: DefinitionSetEnabledInputSchema,

    handler: (input, { auditContext }) => service.setEnabled(input, auditContext),
  });

  return {
    trpc: router({
      list: list.toTRPC(),
      create: create.toTRPC(),
      update: update.toTRPC(),
      setEnabled: setEnabled.toTRPC(),
    }),
  };
}

export type CustomAttributeRouter = ReturnType<typeof createCustomAttributeAdapter>["trpc"];
