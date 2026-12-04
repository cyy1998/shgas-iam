import { defineAdminApiMutationOperation, defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { getAdminAuthorizationContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { getAdminAuditActor, getAdminAuditRequestContext } from "@admin-api/services/audit/audit.context";
import {
  ClientSsoDetailSchema,
  ClientSsoEnabledSchema,
  ClientSsoSaveSchema,
  ClientSsoSecretSchema,
  ClientSsoSelectSchema,
  ClientSsoTargetSchema,
} from "@admin-api/services/client-sso/client-sso.schema";
import type { ClientSsoService } from "@admin-api/services/client-sso/client-sso.service";
import type { Context } from "hono";

export function createClientSsoAdapter(service: ClientSsoService) {
  const target = ClientSsoTargetSchema;
  const detail = defineAdminApiQueryOperation({
    operationId: "admin.clientSso.detail",
    input: target,

    handler: async ({ clientCode }, { hono }) => {
      const { policy, actor } = getAdminAuthorizationContext(hono);
      const [save, selectProtocol, setEnabled, rotateSecret, readSecret] = await Promise.all([
        policy.decideOperation({ actor, operationId: "admin.clientSso.save" }),
        policy.decideOperation({ actor, operationId: "admin.clientSso.selectProtocol" }),
        policy.decideOperation({ actor, operationId: "admin.clientSso.setEnabled" }),
        policy.decideOperation({ actor, operationId: "admin.clientSso.rotateSecret" }),
        policy.decideOperation({ actor, operationId: "admin.clientSso.readSecret" }),
      ]);
      return ClientSsoDetailSchema.parse({
        ...(await service.detail(clientCode)),
        allowedActions: {
          save: save.allowed,
          selectProtocol: selectProtocol.allowed,
          setEnabled: setEnabled.allowed,
          rotateSecret: rotateSecret.allowed,
          readSecret: readSecret.allowed,
        },
      });
    },
  });
  const auditContext = (hono: Context) => ({ ...getAdminAuditActor(hono), ...getAdminAuditRequestContext(hono) });
  const deleteClient = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.delete",
    input: target,

    handler: ({ clientCode }, { hono }) => service.deleteClient(clientCode, auditContext(hono)),
  });
  const save = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.save",
    input: target.extend({ data: ClientSsoSaveSchema }).strict(),

    handler: ({ clientCode, data }, { hono }) => service.save(clientCode, data, auditContext(hono)),
  });
  const selectProtocol = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.selectProtocol",
    input: target.extend({ data: ClientSsoSelectSchema }).strict(),

    handler: ({ clientCode, data }, { hono }) => service.selectProtocol(clientCode, data.config, auditContext(hono)),
  });
  const setEnabled = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.setEnabled",
    input: target.extend({ data: ClientSsoEnabledSchema }).strict(),

    handler: ({ clientCode, data }, { hono }) => service.setEnabled(clientCode, data.enabled, auditContext(hono)),
  });
  const rotateSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.rotateSecret",
    input: target,

    handler: ({ clientCode }, { hono }) => service.rotateSecret(clientCode, auditContext(hono)),
  });
  const readSecret = defineAdminApiMutationOperation({
    operationId: "admin.clientSso.readSecret",
    input: target,

    handler: async ({ clientCode }, { hono }) => {
      hono.header("Cache-Control", "no-store");
      return ClientSsoSecretSchema.parse(await service.readSecret(clientCode, auditContext(hono)));
    },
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
