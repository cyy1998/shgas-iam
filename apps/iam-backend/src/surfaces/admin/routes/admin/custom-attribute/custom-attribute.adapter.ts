import type { CustomAttributeDefinitionCommands } from "@backend/directory/custom-attribute/admin-commands";
import type { CustomAttributeDefinitionQueries } from "@backend/directory/custom-attribute/admin-queries";
import {
  DefinitionCreateInputSchema,
  DefinitionListInputSchema,
  DefinitionSetEnabledInputSchema,
  DefinitionUpdateInputSchema,
} from "@backend/directory/custom-attribute/admin-schema";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { getAdminAuditContext } from "@backend/surfaces/admin/middlewares/audit-context";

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

    handler: (input, { hono }) => service.create(input, getAdminAuditContext(hono)),
  });
  const update = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.update",
    input: DefinitionUpdateInputSchema,

    handler: (input, { hono }) => service.update(input, getAdminAuditContext(hono)),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.setEnabled",
    input: DefinitionSetEnabledInputSchema,

    handler: (input, { hono }) => service.setEnabled(input, getAdminAuditContext(hono)),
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
