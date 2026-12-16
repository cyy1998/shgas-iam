import type { ClientSsoService } from "@backend/directory/client/admin";
import {
  ClientSsoDetailSchema,
  ClientSsoEnabledSchema,
  ClientSsoRotateSchema,
  ClientSsoSaveSchema,
  ClientSsoSelectSchema,
  ClientSsoTargetSchema,
} from "@backend/directory/client/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";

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
    noStore: true,
    input: target.extend({ data: ClientSsoSelectSchema }).strict(),

    handler: async ({ clientCode, data }, { auditContext, authorization }) => ({
      ...(await service.selectProtocol(clientCode, data.config, auditContext)),
      allowedActions: authorization.clientSsoAllowedActions(),
    }),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.setEnabled",
    noStore: true,
    input: target.extend({ data: ClientSsoEnabledSchema }).strict(),

    handler: async ({ clientCode, data }, { auditContext, authorization }) => ({
      ...(await service.setEnabled(clientCode, data.enabled, auditContext)),
      allowedActions: authorization.clientSsoAllowedActions(),
    }),
  });
  const rotateSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.rotateSecret",
    input: ClientSsoRotateSchema,
    noStore: true,
    handler: (input, { auditContext }) => service.rotateSecret(input, auditContext),
  });
  const revokePreviousSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.revokePreviousSecret",
    input: target,
    handler: (input, { auditContext }) => service.revokePreviousSecret(input, auditContext),
  });
  const revokeAllSecrets = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.revokeAllSecrets",
    input: target,
    handler: (input, { auditContext }) => service.revokeAllSecrets(input, auditContext),
  });
  const trpc = router({
    delete: deleteClient.toTRPC(),
    detail: detail.toTRPC(),
    save: save.toTRPC(),
    selectProtocol: selectProtocol.toTRPC(),
    setEnabled: setEnabled.toTRPC(),
    rotateSecret: rotateSecret.toTRPC(),
    revokePreviousSecret: revokePreviousSecret.toTRPC(),
    revokeAllSecrets: revokeAllSecrets.toTRPC(),
  });
  return { trpc };
}

export type ClientSsoRouter = ReturnType<typeof createClientSsoAdapter>["trpc"];
