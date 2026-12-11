import {
  type ClientAdmin,
  ClientCreateDtoSchema,
  ClientPaginationQueryDtoSchema,
  ClientStatusUpdateDtoSchema,
  ClientUpdateDtoSchema,
} from "@backend/directory/client/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { z } from "zod";

export interface CreateClientAdapterDeps {
  clientService: Pick<
    ClientAdmin,
    | "searchClientsForAdmin"
    | "getClientDetailByCode"
    | "createClient"
    | "updateClient"
    | "updateClientStatus"
    | "deleteClient"
  >;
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

    handler: (input, { auditContext }) => deps.clientService.createClient(input, auditContext),
  });

  const updateClient = defineAdminApiMutationOperation({
    operationId: "admin.client.update",
    input: z.object({
      clientCode: z.string(),
      data: ClientUpdateDtoSchema,
    }),

    handler: ({ clientCode, data }, { auditContext }) =>
      deps.clientService.updateClient(clientCode, data, auditContext),
  });

  const updateClientStatus = defineAdminApiMutationOperation({
    operationId: "admin.client.updateStatus",
    input: z.object({
      clientCode: z.string(),
      status: ClientStatusUpdateDtoSchema.shape.status,
    }),

    handler: ({ clientCode, status }, { auditContext }) =>
      deps.clientService.updateClientStatus(clientCode, status, auditContext),
  });

  const deleteClient = defineAdminApiMutationOperation({
    operationId: "admin.client.delete",
    input: z.object({ clientCode: z.string() }),

    handler: ({ clientCode }, { auditContext }) => deps.clientService.deleteClient(clientCode, auditContext),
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
