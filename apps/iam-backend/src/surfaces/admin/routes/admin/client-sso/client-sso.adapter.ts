import type { ClientSsoService } from "@backend/directory/client/admin";
import {
  ClientSsoDetailSchema,
  ClientSsoEnabledSchema,
  ClientSsoSaveSchema,
  ClientSsoSelectSchema,
  ClientSsoTargetSchema,
} from "@backend/directory/client/admin";
import { ClientCredentialValueSchema } from "@backend/identity/client-snapshot";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";

const ClientSsoSecretSchema = ClientCredentialValueSchema.nullable();

export function createClientSsoAdapter(service: ClientSsoService) {
  const target = ClientSsoTargetSchema;
  const detail = defineAdminApiQueryOperation({
    operationId: "admin.clientSso.detail",
    input: target,

    handler: async ({ clientCode }, { authorization }) =>
      ClientSsoDetailSchema.parse({
        ...(await service.detail(clientCode)),
        allowedActions: authorization.clientSsoAllowedActions(),
      }),
  });
  const deleteClient = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.delete",
    input: target,

    handler: ({ clientCode }, { auditContext }) => service.deleteClient(clientCode, auditContext),
  });
  const save = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.save",
    input: target.extend({ data: ClientSsoSaveSchema }).strict(),

    handler: ({ clientCode, data }, { auditContext }) => service.save(clientCode, data, auditContext),
  });
  const selectProtocol = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.selectProtocol",
    input: target.extend({ data: ClientSsoSelectSchema }).strict(),

    handler: ({ clientCode, data }, { auditContext }) => service.selectProtocol(clientCode, data.config, auditContext),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.setEnabled",
    input: target.extend({ data: ClientSsoEnabledSchema }).strict(),

    handler: ({ clientCode, data }, { auditContext }) => service.setEnabled(clientCode, data.enabled, auditContext),
  });
  const rotateSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.rotateSecret",
    input: target,

    handler: ({ clientCode }, { auditContext }) => service.rotateSecret(clientCode, auditContext),
  });
  const readSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.readSecret",
    input: target,
    noStore: true,

    handler: async ({ clientCode }, { auditContext }) =>
      ClientSsoSecretSchema.parse(await service.readSecret(clientCode, auditContext)),
  });
  const trpc = router({
    delete: deleteClient.toTRPC(),
    detail: detail.toTRPC(),
    save: save.toTRPC(),
    selectProtocol: selectProtocol.toTRPC(),
    setEnabled: setEnabled.toTRPC(),
    rotateSecret: rotateSecret.toTRPC(),
    readSecret: readSecret.toTRPC(),
  });
  return { trpc };
}

export type ClientSsoRouter = ReturnType<typeof createClientSsoAdapter>["trpc"];
