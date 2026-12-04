import { defineAdminApiMutationOperation, defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { getAdminAuditActor, getAdminAuditRequestContext } from "@admin-api/services/audit/audit.context";
import {
  DefinitionCreateInputSchema,
  DefinitionListInputSchema,
  DefinitionSetEnabledInputSchema,
  DefinitionUpdateInputSchema,
} from "@admin-api/services/custom-attribute/custom-attribute.schema";
import type { CustomAttributeDefinitionService } from "@admin-api/services/custom-attribute/custom-attribute.service";
import type { Context } from "hono";

function auditContext(hono: Context) {
  return { ...getAdminAuditActor(hono), ...getAdminAuditRequestContext(hono) };
}

export function createCustomAttributeAdapter(service: CustomAttributeDefinitionService) {
  const list = defineAdminApiQueryOperation({
    operationId: "admin.customAttribute.list",
    input: DefinitionListInputSchema,

    handler: ({ entityType }) => service.list(entityType),
  });
  const create = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.create",
    input: DefinitionCreateInputSchema,

    handler: (input, { hono }) => service.create(input, auditContext(hono)),
  });
  const update = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.update",
    input: DefinitionUpdateInputSchema,

    handler: (input, { hono }) => service.update(input, auditContext(hono)),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.customAttribute.setEnabled",
    input: DefinitionSetEnabledInputSchema,

    handler: (input, { hono }) => service.setEnabled(input, auditContext(hono)),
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
