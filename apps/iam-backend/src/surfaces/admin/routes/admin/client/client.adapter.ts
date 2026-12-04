import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { getAdminAuditActor, getAdminAuditRequestContext } from "@backend/surfaces/admin/services/audit/audit.context";
import {
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientStatusUpdateDtoSchema,
  ClientUpdateDtoSchema,
} from "@backend/surfaces/admin/services/client/client.schema";
import type { ClientService } from "@backend/surfaces/admin/services/client/client.service";
import type { Context } from "hono";
import { z } from "zod";

export interface CreateClientAdapterDeps {
  clientService: Pick<
    ClientService,
    | "createClient"
    | "deleteClient"
    | "getClientDetailByCode"
    | "searchClientsForAdmin"
    | "updateClient"
    | "updateClientStatus"
  >;
}

function resolveAuditContext(context?: unknown) {
  const hono = (context as { hono?: Context } | undefined)?.hono;
  if (!hono) {
    return undefined;
  }
  return {
    ...getAdminAuditActor(hono),
    ...getAdminAuditRequestContext(hono),
  };
}

export function createClientAdapter(deps: CreateClientAdapterDeps) {
  const searchClient = defineAdminApiQueryOperation({
    operationId: "admin.client.search",
    input: ClientPaginationQueryDtoSchema,

    handler: (input) => deps.clientService.searchClientsForAdmin(input),
  });

  const getClient = defineAdminApiQueryOperation({
    operationId: "admin.client.detail",
    input: z.object({ clientCode: z.string() }),

    handler: ({ clientCode }) => deps.clientService.getClientDetailByCode(clientCode),
  });

  const createClient = defineAdminApiMutationOperation({
    operationId: "admin.client.create",
    input: ClientCreateDtoSchema,

    handler: (input, context) => deps.clientService.createClient(input, resolveAuditContext(context)),
  });

  const updateClient = defineAdminApiMutationOperation({
    operationId: "admin.client.update",
    input: z.object({
      clientCode: z.string(),
      data: ClientUpdateDtoSchema,
    }),

    handler: ({ clientCode, data }, context) =>
      deps.clientService.updateClient(clientCode, data, resolveAuditContext(context)),
  });

  const updateClientStatus = defineAdminApiMutationOperation({
    operationId: "admin.client.updateStatus",
    input: z.object({
      clientCode: z.string(),
      status: ClientStatusUpdateDtoSchema.shape.status,
    }),

    handler: ({ clientCode, status }, context) =>
      deps.clientService.updateClientStatus(clientCode, status, resolveAuditContext(context)),
  });

  const deleteClient = defineAdminApiMutationOperation({
    operationId: "admin.client.delete",
    input: z.object({ clientCode: z.string() }),

    handler: ({ clientCode }, context) => deps.clientService.deleteClient(clientCode, resolveAuditContext(context)),
  });

  const clientAdminRouter = router({
    search: searchClient.toTRPC(),
    detail: getClient.toTRPC(),
    create: createClient.toTRPC(),
    update: updateClient.toTRPC(),
    updateStatus: updateClientStatus.toTRPC(),
    delete: deleteClient.toTRPC(),
  });

  return {
    clientAdminRouter,
  };
}

export type ClientAdapter = ReturnType<typeof createClientAdapter>;
