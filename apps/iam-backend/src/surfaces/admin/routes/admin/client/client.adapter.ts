import type { AdminClientCommands } from "@backend/directory/client/admin-commands";
import type { AdminClientQueries } from "@backend/directory/client/admin-queries";
import {
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientStatusUpdateDtoSchema,
  ClientUpdateDtoSchema,
} from "@backend/directory/client/admin-schema";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { getAdminAuditContext } from "@backend/surfaces/admin/middlewares/audit-context";
import { z } from "zod";

export interface CreateClientAdapterDeps {
  clientService: Omit<AdminClientCommands, "updateClientById"> & AdminClientQueries;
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

    handler: (input, context) => deps.clientService.createClient(input, getAdminAuditContext(context?.hono)),
  });

  const updateClient = defineAdminApiMutationOperation({
    operationId: "admin.client.update",
    input: z.object({
      clientCode: z.string(),
      data: ClientUpdateDtoSchema,
    }),

    handler: ({ clientCode, data }, context) =>
      deps.clientService.updateClient(clientCode, data, getAdminAuditContext(context?.hono)),
  });

  const updateClientStatus = defineAdminApiMutationOperation({
    operationId: "admin.client.updateStatus",
    input: z.object({
      clientCode: z.string(),
      status: ClientStatusUpdateDtoSchema.shape.status,
    }),

    handler: ({ clientCode, status }, context) =>
      deps.clientService.updateClientStatus(clientCode, status, getAdminAuditContext(context?.hono)),
  });

  const deleteClient = defineAdminApiMutationOperation({
    operationId: "admin.client.delete",
    input: z.object({ clientCode: z.string() }),

    handler: ({ clientCode }, context) =>
      deps.clientService.deleteClient(clientCode, getAdminAuditContext(context?.hono)),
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
