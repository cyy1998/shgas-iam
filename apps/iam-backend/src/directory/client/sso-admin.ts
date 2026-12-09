import { randomBytes, randomUUID } from "node:crypto";
import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import {
  ClientCodeImmutableError,
  ClientHasOpenDelegationError,
  ClientHasRoleError,
  ClientNotFoundError,
  normalizeClientSsoConfig,
} from "@backend/directory/domain/client";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { type ClientSsoConfig, ClientSsoProtocol, OidcClientType } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { ClientWriteTarget } from "./internal/admin-types";
import {
  type BindAdminClientMutationTarget,
  type CreateAdminClientMutationOptions,
  createAdminClientMutation,
} from "./internal/client-mutation";
import { createClientSsoRepository } from "./internal/postgres";
import type { ClientSsoRecord, ClientSsoSave, ClientSsoStorageUpdate } from "./internal/sso-types";
import { ClientSsoSaveSchema, ClientSsoSelectSchema, toClientSsoAdminDto } from "./sso-schema";

export { createClientSsoRepository } from "./internal/postgres";

function createClientSsoCredential(): { secret: string; id: string; updatedAt: string } {
  return {
    secret: randomBytes(32).toString("base64url"),
    id: randomUUID(),
    updatedAt: new Date().toISOString(),
  };
}

export function assertClientCodeUnchanged(currentClientCode: string, nextClientCode: string | undefined) {
  if (nextClientCode !== undefined && nextClientCode !== currentClientCode) {
    throw new ClientCodeImmutableError();
  }
}

export interface ClientSsoServiceDeps extends CreateAdminClientMutationOptions {
  sessionTermination?: { revokeClientSessions: (clientCode: string) => Promise<unknown> };
  client: ReturnType<typeof createClientSsoRepository>;
  createCredential?: typeof createClientSsoCredential;
}

export function bindClientSsoTransaction(tx: SourceTx) {
  return {
    client: createClientSsoRepository(tx.db),
    audit: createAdminAuditWriter(createAuditRepository(tx.db)),
  };
}

export function createClientSsoService(deps: ClientSsoServiceDeps, bind = bindClientSsoTransaction) {
  const createCredential = deps.createCredential ?? createClientSsoCredential;
  const mutation = createAdminClientMutation(deps);
  const deletion = createAdminMutation<SourceTx & { bindTarget: BindAdminClientMutationTarget }>({
    transaction: (command, options) =>
      mutation.transaction((tx, bindTarget) => command({ ...tx, bindTarget }), options),
  });
  async function detail(clientCode: string) {
    const client = await deps.client.getDetail(clientCode);
    if (!client) throw new ClientNotFoundError();
    return client;
  }

  async function deleteClient(
    clientCode: string,
    auditContext?: AdminAuditContext,
  ): Promise<{ changed: boolean; result: null }> {
    const termination = deps.sessionTermination;
    if (!termination) throw new Error("Client session termination must be configured");
    return await deletion.transaction(async (tx) => {
      const { client: repository, audit } = bind(tx);
      const client = await repository.lock(clientCode, true);
      if (!client) throw new ClientNotFoundError();
      if (!client.isDelete) {
        const blockers = await repository.getDeletionBlockers(client.id);
        if (blockers.hasOpenDelegations) throw new ClientHasOpenDelegationError();
        if (blockers.hasUndeletedRoles) throw new ClientHasRoleError();
      }
      return await tx.bindTarget(client.clientCode, async () => {
        const changed = !client.isDelete;
        if (changed && !(await repository.softDelete(client.clientCode)))
          throw new Error("Locked Client disappeared during deletion");
        await audit.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.delete",
            {
              type: "client",
              id: client.id,
              code: client.clientCode,
              name: client.clientName,
            },
            { changed, deleted: true },
            auditContext,
          ),
        );
        tx.afterCommit.bestEffort("admin.client.sessions.terminate", async () => {
          await termination.revokeClientSessions(client.clientCode);
        });
        return { changed, result: null };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  async function write(
    target: ClientWriteTarget,
    action: string,
    intentAudit: boolean,
    patchFor: (client: ClientSsoRecord) => ClientSsoStorageUpdate,
    auditContext?: AdminAuditContext,
  ) {
    return mutation.transaction(async (tx, bindTarget) => {
      const { client: repository, audit } = bind(tx);
      const client = await repository.lock(target);
      if (!client) throw new ClientNotFoundError();
      if (typeof target !== "string") assertClientCodeUnchanged(client.clientCode, target.clientCode);
      return bindTarget(client.clientCode, async () => {
        const patch = patchFor(client);
        const changed = Object.entries(patch).some(([key, value]) => {
          const current =
            key === "ssoConfig" && client.ssoConfig !== null
              ? normalizeClientSsoConfig(client.ssoConfig)
              : client[key as keyof ClientSsoRecord];
          return JSON.stringify(current) !== JSON.stringify(value);
        });
        const result = changed ? await repository.update(client.clientCode, patch) : client;
        if (!result) throw new Error("Locked Client disappeared during update");
        if (changed || intentAudit) {
          await audit.recordAuditLog(
            buildAdminResourceAudit(
              action,
              {
                type: "client",
                id: client.id,
                code: client.clientCode,
                name: client.clientName,
              },
              {
                changed,
                protocol: result.ssoConfig?.protocol ?? null,
                ssoEnabled: result.ssoEnabled,
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                changedFields: Object.keys(patch).filter((key) => !key.startsWith("ssoSecret")),
                ...(patch.ssoCredentialId !== undefined ? { credentialId: result.ssoCredentialId } : {}),
              },
              auditContext,
            ),
          );
        }
        return { changed, result: toClientSsoAdminDto(result) };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  function secretIfRequired(client: ClientSsoRecord, config: ClientSsoConfig | null): ClientSsoStorageUpdate {
    if (client.ssoSecret !== null || config === null) return {};
    const required =
      config.protocol === ClientSsoProtocol.CustomSso || config.clientType === OidcClientType.Confidential;
    if (!required) return {};
    const credential = createCredential();
    return { ssoSecret: credential.secret, ssoCredentialId: credential.id, ssoSecretUpdatedAt: credential.updatedAt };
  }

  function selectProtocol(clientCode: string, config: ClientSsoConfig | null, context?: AdminAuditContext) {
    const parsed = ClientSsoSelectSchema.parse({ config }).config;
    const normalized = parsed === null ? null : normalizeClientSsoConfig(parsed);
    return write(
      clientCode,
      "admin.client.sso_select",
      true,
      (client) => ({
        ssoConfig: normalized,
        ...(normalized === null ? { ssoEnabled: false } : {}),
        ...secretIfRequired(client, normalized),
      }),
      context,
    );
  }

  function setEnabled(clientCode: string, enabled: boolean, context?: AdminAuditContext) {
    return write(
      clientCode,
      "admin.client.sso_enabled",
      true,
      (client) => {
        if (enabled && client.ssoConfig === null) throw new BadRequestError("未配置 SSO，不能启用");
        return { ssoEnabled: enabled, ...(enabled ? secretIfRequired(client, client.ssoConfig) : {}) };
      },
      context,
    );
  }

  function save(target: ClientWriteTarget, input: ClientSsoSave, context?: AdminAuditContext) {
    if (typeof target === "string") {
      const patch = ClientSsoSaveSchema.parse(input);
      return write(target, "admin.client.update", patch.status !== undefined, () => patch, context);
    }
    return write(
      target,
      "admin.client.update",
      input.status !== undefined,
      () => {
        if (!Object.values(input).some((value) => value !== undefined))
          throw new BadRequestError("至少提交一个客户端更新字段");
        return ClientSsoSaveSchema.parse(input);
      },
      context,
    );
  }
  function rotateSecret(clientCode: string, context?: AdminAuditContext) {
    return write(
      clientCode,
      "admin.client.sso_secret_rotate",
      true,
      () => {
        const credential = createCredential();
        return {
          ssoSecret: credential.secret,
          ssoCredentialId: credential.id,
          ssoSecretUpdatedAt: credential.updatedAt,
        };
      },
      context,
    );
  }

  async function readSecret(clientCode: string, context?: AdminAuditContext) {
    try {
      // This audited read deliberately bypasses authentication caches and mutation invalidation.
      return await deps.uow.transaction(async (tx) => {
        const { client: repository, audit } = bind(tx);
        const client = await repository.get(clientCode);
        if (!client) throw new ClientNotFoundError();
        await audit.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.sso_secret_read",
            {
              type: "client",
              id: client.id,
              code: client.clientCode,
              name: client.clientName,
            },
            { credentialId: client.ssoCredentialId },
            context,
          ),
        );
        return client.ssoSecret === null
          ? null
          : {
              secret: client.ssoSecret,
              credentialId: client.ssoCredentialId!,
              updatedAt: new Date(client.ssoSecretUpdatedAt!).toISOString(),
            };
      }, adminAuditTransactionOptions(context));
    } catch (error) {
      if (error instanceof ClientNotFoundError) throw error;
      // Do not retain driver errors/parameters in a cause which a protocol logger could serialize.
      throw new CustomError("当前 Secret 读取审计未确认，未交付凭据；可主动重新读取", {
        code: DirectoryErrorCode.AdminClientSecretReadAuditFailed,
        httpStatus: INTERNAL_SERVER_ERROR,
      });
    }
  }
  return { detail, save, selectProtocol, setEnabled, rotateSecret, readSecret, deleteClient };
}
export type ClientSsoService = ReturnType<typeof createClientSsoService>;
