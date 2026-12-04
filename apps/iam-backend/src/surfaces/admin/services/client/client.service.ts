import {
  ClientCodeExistsError,
  ClientCodeImmutableError,
  ClientNotFoundError,
  toGenericClientRuntimeDto,
} from "@backend/directory/domain/client";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildAdminClientAudit } from "@backend/surfaces/admin/services/audit/events/client.audit";
import { type ClientStatus, GLOBAL_ROLE_NAMESPACE, GLOBAL_ROLE_PREFIX } from "@iam/contracts-core";
import type {
  AdminClientCachePort,
  AdminClientMutationLoggerPort,
  AdminClientRuntimeInvalidationPort,
} from "./client.port";
import type { ClientRepository } from "./client.repository";
import { toClientAdminDetailDto, toClientAdminListDto } from "./client.schema";
import type {
  ClientAdminListDto,
  ClientCreateDto,
  ClientInputDto,
  ClientPaginationQueryDto,
  ClientUpdateDto,
} from "./client.type";
import type { BindAdminClientMutationTarget } from "./client-mutation";
import { createAdminClientMutation } from "./client-mutation";

function toPageResult(rows: ClientAdminListDto[], total: number, query: ClientPaginationQueryDto) {
  return {
    result: rows,
    total,
    pageNum: query.pageNum,
    pageSize: query.pageSize,
    pages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
  };
}

function assertClientCodeUnchanged(currentClientCode: string, nextClientCode: string | undefined) {
  if (nextClientCode !== undefined && nextClientCode !== currentClientCode) {
    throw new ClientCodeImmutableError();
  }
}

export interface AdminClientTransactionPorts {
  clientRepository: Pick<
    ClientRepository,
    "getAnyClientByCode" | "getClientByCode" | "lockClientByCode" | "createClient" | "updateClientByCode"
  >;
  auditService: AuditLogWriterPort;
}

export interface AdminClientServiceDeps {
  clientRepository: Pick<ClientRepository, "searchClientsPaged" | "getClientByCode" | "getClientById">;
  clientCache: AdminClientCachePort;
  clientRuntimeInvalidation: AdminClientRuntimeInvalidationPort;
  clientMutationLogger: AdminClientMutationLoggerPort;
  management: {
    save: (
      clientCode: string,
      data: Pick<ClientUpdateDto, "clientName" | "url" | "status" | "description">,
      auditContext?: AdminAuditContext,
    ) => Promise<{ changed: boolean }>;
    deleteClient: (clientCode: string, auditContext?: AdminAuditContext) => Promise<{ changed: boolean; result: null }>;
  };
  uow: UnitOfWorkPort<AdminClientTransactionPorts>;
}

export function createClientService(deps: AdminClientServiceDeps) {
  const clientMutation = createAdminClientMutation({
    invalidation: deps.clientRuntimeInvalidation,
    logger: deps.clientMutationLogger,
    uow: deps.uow,
  });

  const basicMutation = createAdminMutation<
    AdminClientTransactionPorts & {
      bindTarget: BindAdminClientMutationTarget;
    }
  >({
    transaction: (command, options) =>
      clientMutation.transaction((tx, bindTarget) => command({ ...tx, bindTarget }), options),
  });

  async function searchClientsForAdmin(query: ClientPaginationQueryDto) {
    const { rows, total } = await deps.clientRepository.searchClientsPaged(query);
    return toPageResult(rows.map(toClientAdminListDto), total, query);
  }

  async function getClientDetailByCode(clientCode: string) {
    const client = await deps.clientRepository.getClientByCode(clientCode);
    if (client === null) throw new ClientNotFoundError("客户端不存在");
    return toClientAdminDetailDto(client);
  }

  async function createClient(clientDto: ClientCreateDto, auditContext?: AdminAuditContext) {
    if (clientDto.clientCode === GLOBAL_ROLE_NAMESPACE || clientDto.clientCode.startsWith(GLOBAL_ROLE_PREFIX)) {
      throw new BadRequestError("应用编码不能占用全局角色命名空间");
    }
    return await basicMutation.transaction(async (tx) => {
      const existing = await tx.clientRepository.getAnyClientByCode(clientDto.clientCode);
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
        registerGenericCacheInvalidation(() => deps.clientCache.invalidateClient(created));
        return { changed: true, result: toClientAdminDetailDto(client) };
      });
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateInternalApiSecret(
    clientCode: string,
    data: Pick<ClientUpdateDto, "extAttributes"> & { clientSecret: string },
    auditContext?: AdminAuditContext,
  ) {
    return await basicMutation.locked(
      (tx) => tx.clientRepository.lockClientByCode(clientCode),
      () => new ClientNotFoundError("客户端不存在"),
      async (tx, existing) =>
        tx.bindTarget(existing.clientCode, async (registerGenericCacheInvalidation) => {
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
          registerGenericCacheInvalidation(() =>
            deps.clientCache.invalidateUpdatedClient(parsedExisting, parsedUpdated),
          );
          return { changed, result: null };
        }),
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function updateClient(clientCode: string, data: ClientUpdateDto, auditContext?: AdminAuditContext) {
    if (!Object.entries(data).some(([key, value]) => key !== "extAttributes" && value !== undefined))
      throw new BadRequestError("至少提交一个客户端更新字段");
    const { clientSecret, extAttributes, ...patch } = data;
    if (clientSecret === undefined) {
      const result = await deps.management.save(clientCode, patch, auditContext);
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
    const { id, clientCode, ...data } = clientDto;
    const existing = await deps.clientRepository.getClientById(id);
    if (!existing) throw new ClientNotFoundError();
    assertClientCodeUnchanged(existing.clientCode, clientCode);
    return await updateClient(existing.clientCode, data, auditContext);
  }

  async function updateClientStatus(clientCode: string, status: ClientStatus, auditContext?: AdminAuditContext) {
    return await updateClient(clientCode, { status }, auditContext);
  }

  return {
    createClient,
    searchClientsForAdmin,
    getClientDetailByCode,
    updateClient,
    updateClientById,
    updateClientStatus,
    deleteClient: deps.management.deleteClient,
  };
}
export type ClientService = ReturnType<typeof createClientService>;
