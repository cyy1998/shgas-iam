import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import {
  ClientCodeExistsError,
  ClientNotFoundError,
  toGenericClientRuntimeDto,
} from "@backend/directory/domain/client";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { type ClientStatus, GLOBAL_ROLE_NAMESPACE, GLOBAL_ROLE_PREFIX } from "@iam/contracts-core";
import { toClientAdminDetailDto } from "./admin-schema";
import type { ClientCreateDto, ClientInputDto, ClientUpdateDto, ClientWriteTarget } from "./internal/admin-types";
import { buildAdminClientAudit } from "./internal/audit";
import {
  type BindAdminClientMutationTarget,
  type CreateAdminClientMutationOptions,
  createAdminClientMutation,
} from "./internal/client-mutation";
import { type ClientRepository, createClientRepository } from "./internal/postgres";
import { assertClientCodeUnchanged, type ClientSsoService } from "./sso-admin";

export interface AdminClientCommandDeps extends CreateAdminClientMutationOptions {
  clientRepository: ClientRepository;
  invalidateClient: (client: ReturnType<typeof toGenericClientRuntimeDto>) => Promise<unknown>;
  invalidateUpdatedClient: (
    oldClient: ReturnType<typeof toGenericClientRuntimeDto>,
    newClient: ReturnType<typeof toGenericClientRuntimeDto>,
  ) => Promise<unknown>;
  saveClientDetails: ClientSsoService["save"];
  deleteClient: (clientCode: string, auditContext?: AdminAuditContext) => Promise<{ changed: boolean; result: null }>;
}

export function bindAdminClientTransaction(tx: SourceTx) {
  return {
    clientRepository: createClientRepository(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
  };
}

export function createAdminClientCommands(deps: AdminClientCommandDeps, bind = bindAdminClientTransaction) {
  const clientMutation = createAdminClientMutation(deps);
  const basicMutation = createAdminMutation<
    ReturnType<typeof bindAdminClientTransaction> & {
      bindTarget: BindAdminClientMutationTarget;
    }
  >({
    transaction: (command, options) =>
      clientMutation.transaction(
        (tx, bindTarget) => command({ ...bind(tx), afterCommit: tx.afterCommit, bindTarget }),
        options,
      ),
  });

  async function createClient(clientDto: ClientCreateDto, auditContext?: AdminAuditContext) {
    if (clientDto.clientCode === GLOBAL_ROLE_NAMESPACE || clientDto.clientCode.startsWith(GLOBAL_ROLE_PREFIX)) {
      throw new BadRequestError("应用编码不能占用全局角色命名空间");
    }
    return await basicMutation.transaction(async (tx) => {
      const existing = await tx.clientRepository.findAnyClientIdByCode(clientDto.clientCode);
      if (existing !== null) throw new ClientCodeExistsError("客户端编码已存在");

      return await tx.bindTarget(clientDto.clientCode, async (registerGenericCacheInvalidation) => {
        const client = await tx.clientRepository.createClient(clientDto);
        if (client === null) throw new Error("Client insert returned no row");
        const created = toGenericClientRuntimeDto(client);
        await tx.auditService.recordAuditLog(
          buildAdminClientAudit(
            "admin.client.create",
            created,
            {
              changed: true,
              clientSecretProvided: clientDto.clientSecret !== undefined,
            },
            auditContext,
          ),
        );
        registerGenericCacheInvalidation(() => deps.invalidateClient(created));
        return { changed: true, result: toClientAdminDetailDto(client) };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateInternalApiSecret(
    target: ClientWriteTarget,
    data: Pick<ClientUpdateDto, "extAttributes"> & { clientSecret: string },
    auditContext?: AdminAuditContext,
    hasProfilePatch = false,
  ) {
    return await basicMutation.locked(
      (tx) =>
        typeof target === "string"
          ? tx.clientRepository.lockClientByCode(target)
          : tx.clientRepository.lockClientById(target.id),
      () => new ClientNotFoundError("客户端不存在"),
      async (tx, existing) => {
        if (typeof target !== "string") assertClientCodeUnchanged(existing.clientCode, target.clientCode);
        if (hasProfilePatch) throw new BadRequestError("Internal API 凭据必须独立更新");
        return await tx.bindTarget(existing.clientCode, async (registerGenericCacheInvalidation) => {
          const changed = data.clientSecret !== existing.clientSecret;
          const client = changed ? await tx.clientRepository.updateClientByCode(existing.clientCode, data) : existing;
          if (client === null) throw new Error("Locked Client update returned no row");
          const parsedExisting = toGenericClientRuntimeDto(existing);
          const parsedUpdated = toGenericClientRuntimeDto(client);
          const { clientSecret: _secret, ...attributes } = data;
          await tx.auditService.recordAuditLog(
            buildAdminClientAudit(
              changed ? "admin.client.rotate_secret" : "admin.client.update",
              parsedUpdated,
              {
                changed,
                previousClientCode: existing.clientCode,
                patch: { ...attributes, clientSecretRotated: changed },
              },
              auditContext,
            ),
          );
          registerGenericCacheInvalidation(() => deps.invalidateUpdatedClient(parsedExisting, parsedUpdated));
          return { changed, result: null };
        });
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function updateClient(clientCode: string, data: ClientUpdateDto, auditContext?: AdminAuditContext) {
    if (!Object.entries(data).some(([key, value]) => key !== "extAttributes" && value !== undefined))
      throw new BadRequestError("至少提交一个客户端更新字段");
    const { clientSecret, extAttributes, ...patch } = data;
    if (clientSecret === undefined) {
      const result = await deps.saveClientDetails(clientCode, patch, auditContext);
      return { changed: result.changed, result: null };
    }
    if (Object.values(patch).some((value) => value !== undefined))
      throw new BadRequestError("Internal API 凭据必须独立更新");
    return await updateInternalApiSecret(
      clientCode,
      { clientSecret, ...(extAttributes === undefined ? {} : { extAttributes }) },
      auditContext,
    );
  }

  async function updateClientById(clientDto: ClientInputDto, auditContext?: AdminAuditContext) {
    const { id, clientCode, clientSecret, extAttributes, ...patch } = clientDto;
    const target = { id, clientCode };
    if (clientSecret === undefined) {
      const result = await deps.saveClientDetails(target, patch, auditContext);
      return { changed: result.changed, result: null };
    }
    return await updateInternalApiSecret(
      target,
      { clientSecret, ...(extAttributes === undefined ? {} : { extAttributes }) },
      auditContext,
      Object.values(patch).some((value) => value !== undefined),
    );
  }

  async function updateClientStatus(clientCode: string, status: ClientStatus, auditContext?: AdminAuditContext) {
    return await updateClient(clientCode, { status }, auditContext);
  }

  return {
    createClient,
    updateClient,
    updateClientById,
    updateClientStatus,
    deleteClient: deps.deleteClient,
  };
}
export type AdminClientCommands = ReturnType<typeof createAdminClientCommands>;
