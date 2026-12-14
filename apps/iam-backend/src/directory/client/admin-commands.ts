import { randomBytes, randomUUID } from "node:crypto";
import { adminAuditTransactionOptions } from "@backend/directory/admin/mutation";
import {
  ClientCodeExistsError,
  ClientHasOpenDelegationError,
  ClientHasRoleError,
  ClientNotFoundError,
  normalizeClientSsoConfig,
} from "@backend/directory/domain/client";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import {
  type AdminAuditContext,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/platform/runtime/audit";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import { createPageResult } from "@backend/platform/runtime/pagination";
import type { AfterCommitRegistrationPort } from "@backend/platform/unit-of-work";
import {
  type ApplicationAdmissionInput,
  type ApplicationAdmissionResult,
  type ClientSsoConfig,
  ClientSsoProtocol,
  type ClientStatus,
  GLOBAL_ROLE_NAMESPACE,
  GLOBAL_ROLE_PREFIX,
  OidcClientType,
} from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import { type AdminMutationResult, DirectoryErrorCode } from "@iam/contracts-directory";
import { toClientAdminDetailDto, toClientAdminListDto } from "./admin-schema";
import type {
  AdminClientRecord,
  ClientAdmissionFilter,
  ClientCreateDto,
  ClientPaginationQueryDto,
  ClientSsoSave,
  ClientSsoStorageUpdate,
  ClientUpdateDto,
} from "./internal/admin-types";
import { buildAdminClientAudit, clientAuditTarget } from "./internal/audit";
import { type ClientRepository, createClientRepository } from "./internal/postgres";
import { ClientSsoSaveSchema, ClientSsoSelectSchema, toClientSsoAdminDto } from "./sso-schema";

export interface ClientCacheInvalidationTarget {
  readonly clientCode: string;
  readonly clientSecret: string;
}

export interface ClientCacheInvalidation {
  readonly invalidateRuntimeSnapshot: (clientCode: string) => Promise<unknown>;
  readonly invalidateClient: (client: ClientCacheInvalidationTarget) => Promise<unknown>;
  readonly invalidateUpdatedClient: (
    oldClient: ClientCacheInvalidationTarget,
    newClient: ClientCacheInvalidationTarget,
  ) => Promise<unknown>;
}

export interface ClientAdminAdmissionDeps<Filter extends ClientAdmissionFilter = ClientAdmissionFilter> {
  validateFilter: (input: unknown) => Filter | undefined;
  evaluate: (input: ApplicationAdmissionInput) => Promise<ApplicationAdmissionResult>;
  adminClientCodes: readonly string[];
}

export interface ClientAdminDeps<Filter extends ClientAdmissionFilter = ClientAdmissionFilter> {
  clientRepository: ClientRepository;
  uow: SourceUnitOfWork;
  clientCache: ClientCacheInvalidation;
  sessionTermination?: { revokeClientSessions: (clientCode: string) => Promise<unknown> };
  admission?: ClientAdminAdmissionDeps<Filter>;
  createCredential?: typeof createClientSsoCredential;
}

export function bindClientAdminTransaction(tx: SourceTx) {
  return {
    clientRepository: createClientRepository(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
  };
}

function registerClientCacheInvalidation(
  afterCommit: AfterCommitRegistrationPort,
  clientCache: ClientCacheInvalidation,
  before: ClientCacheInvalidationTarget | null,
  after: ClientCacheInvalidationTarget,
) {
  afterCommit.bestEffort("admin.client.runtime_snapshot.invalidate", async () => {
    await clientCache.invalidateRuntimeSnapshot(after.clientCode);
  });
  afterCommit.bestEffort("admin.client.cache.invalidate", async () => {
    if (before === null || before.clientSecret === after.clientSecret) {
      await clientCache.invalidateClient(after);
    } else {
      await clientCache.invalidateUpdatedClient(before, after);
    }
  });
}

function createClientSsoCredential(): { secret: string; id: string; updatedAt: string } {
  return {
    secret: randomBytes(32).toString("base64url"),
    id: randomUUID(),
    updatedAt: new Date().toISOString(),
  };
}

type ClientAdminTransaction = ReturnType<typeof bindClientAdminTransaction>;

export function createClientAdmin<Filter extends ClientAdmissionFilter = ClientAdmissionFilter>(
  deps: ClientAdminDeps<Filter>,
  bind = bindClientAdminTransaction,
) {
  const createCredential = deps.createCredential ?? createClientSsoCredential;

  function runLocked<T, Locked extends ClientCacheInvalidationTarget>(
    lock: (clientRepository: ClientRepository) => Promise<Locked | null>,
    auditContext: AdminAuditContext | undefined,
    mutate: (
      tx: ClientAdminTransaction,
      client: Locked,
    ) => Promise<{
      result: AdminMutationResult<T>;
      updated?: ClientCacheInvalidationTarget;
      afterCommit?: (port: AfterCommitRegistrationPort) => void;
    }>,
  ) {
    return deps.uow.transaction(async (rawTx) => {
      const tx = bind(rawTx);
      const existing = await lock(tx.clientRepository);
      if (existing === null) throw new ClientNotFoundError("客户端不存在");
      const outcome = await mutate(tx, existing);
      registerClientCacheInvalidation(rawTx.afterCommit, deps.clientCache, existing, outcome.updated ?? existing);
      outcome.afterCommit?.(rawTx.afterCommit);
      return outcome.result;
    }, adminAuditTransactionOptions(auditContext));
  }

  async function searchClientsForAdmin(query: ClientPaginationQueryDto) {
    const { rows, total } = await deps.clientRepository.searchClientsPaged(query);
    return createPageResult({ ...query, result: rows.map(toClientAdminListDto), total });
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
    return await deps.uow.transaction(async (rawTx) => {
      const { clientRepository, auditService } = bind(rawTx);
      const existing = await clientRepository.findAnyClientIdByCode(clientDto.clientCode);
      if (existing !== null) throw new ClientCodeExistsError("客户端编码已存在");
      const client = await clientRepository.createClient(clientDto);
      if (client === null) throw new Error("Client insert returned no row");
      await auditService.recordAuditLog(
        buildAdminClientAudit(
          "admin.client.create",
          client,
          { changed: true, clientSecretProvided: clientDto.clientSecret !== undefined },
          auditContext,
        ),
      );
      registerClientCacheInvalidation(rawTx.afterCommit, deps.clientCache, null, client);
      return { changed: true, result: toClientAdminDetailDto(client) };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateClient(clientCode: string, data: ClientUpdateDto, auditContext?: AdminAuditContext) {
    const { clientSecret, extAttributes, ...patch } = data;
    const hasProfilePatch = Object.values(patch).some((value) => value !== undefined);
    if (clientSecret === undefined) {
      if (!hasProfilePatch) throw new BadRequestError("至少提交一个客户端更新字段");
      const result = await saveSso(clientCode, patch, auditContext);
      return { changed: result.changed, result: null };
    }
    if (hasProfilePatch) throw new BadRequestError("Internal API 凭据必须独立更新");
    return runLocked(
      (clientRepository) => clientRepository.lockClient(clientCode),
      auditContext,
      async ({ clientRepository, auditService }, existing) => {
        const attributes = extAttributes === undefined ? {} : { extAttributes };
        const changed = clientSecret !== existing.clientSecret;
        const client = changed
          ? await clientRepository.updateInternalApiSecret(existing.clientCode, { ...attributes, clientSecret })
          : existing;
        if (client === null) throw new Error("Locked Client update returned no row");
        await auditService.recordAuditLog(
          buildAdminClientAudit(
            changed ? "admin.client.rotate_secret" : "admin.client.update",
            client,
            {
              changed,
              previousClientCode: existing.clientCode,
              patch: { ...attributes, clientSecretRotated: changed },
            },
            auditContext,
          ),
        );
        return { result: { changed, result: null }, updated: client };
      },
    );
  }

  function updateClientStatus(clientCode: string, status: ClientStatus, auditContext?: AdminAuditContext) {
    return updateClient(clientCode, { status }, auditContext);
  }

  async function deleteClient(
    clientCode: string,
    auditContext?: AdminAuditContext,
  ): Promise<{ changed: boolean; result: null }> {
    const termination = deps.sessionTermination;
    if (!termination) throw new Error("Client session termination must be configured");
    return runLocked(
      (clientRepository) => clientRepository.lockClient(clientCode, true),
      auditContext,
      async ({ clientRepository, auditService }, client) => {
        const changed = !client.isDelete;
        if (changed) {
          const blockers = await clientRepository.getDeletionBlockers(client.id);
          if (blockers.hasOpenDelegations) throw new ClientHasOpenDelegationError();
          if (blockers.hasUndeletedRoles) throw new ClientHasRoleError();
          if (!(await clientRepository.softDelete(client.clientCode))) {
            throw new Error("Locked Client disappeared during deletion");
          }
        }
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.delete",
            clientAuditTarget(client),
            { changed, deleted: true },
            auditContext,
          ),
        );
        return {
          result: { changed, result: null },
          afterCommit(afterCommit) {
            afterCommit.bestEffort("admin.client.sessions.terminate", async () => {
              await termination.revokeClientSessions(client.clientCode);
            });
          },
        };
      },
    );
  }

  async function ssoDetail(clientCode: string) {
    const client = await deps.clientRepository.getSsoDetail(clientCode);
    if (client === null) throw new ClientNotFoundError();
    return client;
  }

  function writeSso(
    clientCode: string,
    action: string,
    intentAudit: boolean,
    patchFor: (client: AdminClientRecord) => ClientSsoStorageUpdate,
    auditContext?: AdminAuditContext,
  ) {
    return runLocked(
      (clientRepository) => clientRepository.lockClient(clientCode),
      auditContext,
      async ({ clientRepository, auditService }, client) => {
        const patch = patchFor(client);
        const changed = Object.entries(patch).some(([key, value]) => {
          if (key === "ssoSecret" || key === "ssoCredentialId" || key === "ssoSecretUpdatedAt") return true;
          const current =
            key === "ssoConfig" && client.ssoConfig !== null
              ? normalizeClientSsoConfig(client.ssoConfig)
              : client[key as keyof AdminClientRecord];
          return JSON.stringify(current) !== JSON.stringify(value);
        });
        const result = changed ? await clientRepository.updateSsoFields(client.clientCode, patch) : client;
        if (result === null) throw new Error("Locked Client disappeared during update");
        if (changed || intentAudit) {
          await auditService.recordAuditLog(
            buildAdminResourceAudit(
              action,
              clientAuditTarget(client),
              {
                changed,
                protocol: result.ssoConfig?.protocol ?? null,
                ssoEnabled: result.ssoEnabled,
                ...(patch.status !== undefined ? { status: patch.status } : {}),
                changedFields: Object.keys(patch).filter((key) => !key.startsWith("ssoSecret")),
                ...(patch.ssoCredentialId !== undefined ? { credentialId: patch.ssoCredentialId } : {}),
              },
              auditContext,
            ),
          );
        }
        return { result: { changed, result: toClientSsoAdminDto(result) }, updated: result };
      },
    );
  }

  function credentialPatch(): ClientSsoStorageUpdate {
    const credential = createCredential();
    return { ssoSecret: credential.secret, ssoCredentialId: credential.id, ssoSecretUpdatedAt: credential.updatedAt };
  }

  function secretIfRequired(client: AdminClientRecord, config: ClientSsoConfig | null): ClientSsoStorageUpdate {
    if (client.hasSsoSecret || config === null) return {};
    const required =
      config.protocol === ClientSsoProtocol.CustomSso || config.clientType === OidcClientType.Confidential;
    return required ? credentialPatch() : {};
  }

  function selectProtocol(clientCode: string, config: ClientSsoConfig | null, context?: AdminAuditContext) {
    const parsed = ClientSsoSelectSchema.parse({ config }).config;
    const normalized = parsed === null ? null : normalizeClientSsoConfig(parsed);
    return writeSso(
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

  function setSsoEnabled(clientCode: string, enabled: boolean, context?: AdminAuditContext) {
    return writeSso(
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

  function saveSso(clientCode: string, input: ClientSsoSave, context?: AdminAuditContext) {
    const patch = ClientSsoSaveSchema.parse(input);
    return writeSso(clientCode, "admin.client.update", patch.status !== undefined, () => patch, context);
  }

  function rotateSecret(clientCode: string, context?: AdminAuditContext) {
    return writeSso(clientCode, "admin.client.sso_secret_rotate", true, credentialPatch, context);
  }

  async function readSecret(clientCode: string, context?: AdminAuditContext) {
    try {
      return await deps.uow.transaction(async (tx) => {
        const { clientRepository, auditService } = bind(tx);
        const client = await clientRepository.getSsoCredential(clientCode);
        if (client === null) throw new ClientNotFoundError();
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.sso_secret_read",
            clientAuditTarget(client),
            { credentialId: client.ssoCredentialId },
            context,
          ),
        );
        const { ssoSecret, ssoCredentialId, ssoSecretUpdatedAt } = client;
        if (ssoSecret === null) return null;
        if (ssoCredentialId === null || ssoSecretUpdatedAt === null) {
          throw new Error("Stored Client SSO credential metadata is missing");
        }
        return {
          secret: ssoSecret,
          credentialId: ssoCredentialId,
          updatedAt: new Date(ssoSecretUpdatedAt).toISOString(),
        };
      }, adminAuditTransactionOptions(context));
    } catch (error) {
      if (error instanceof ClientNotFoundError) throw error;
      throw new CustomError("当前 Secret 读取审计未确认，未交付凭据；可主动重新读取", {
        code: DirectoryErrorCode.AdminClientSecretReadAuditFailed,
        httpStatus: INTERNAL_SERVER_ERROR,
      });
    }
  }

  function requireBusinessClient(clientCode: string) {
    const admission = deps.admission;
    if (!admission) throw new Error("Client admission must be configured");
    if (admission.adminClientCodes.includes(clientCode)) throw new ClientNotFoundError();
    return admission;
  }

  function parseAdmissionFilter(admission: ClientAdminAdmissionDeps<Filter>, input: unknown) {
    const filter = admission.validateFilter(input);
    if (filter === undefined) throw new BadRequestError("应用准入条件无效");
    return filter;
  }

  async function admissionDetail(clientCode: string) {
    const admission = requireBusinessClient(clientCode);
    const client = await deps.clientRepository.getAdmission(clientCode);
    if (client === null) throw new ClientNotFoundError();
    const filter = client.filter === null ? null : admission.validateFilter(client.filter);
    if (filter === undefined) throw new Error("Stored client admission policy is invalid");
    return { enabled: client.enabled, filter };
  }

  function saveAdmission(clientCode: string, input: unknown, auditContext?: AdminAuditContext) {
    const admission = requireBusinessClient(clientCode);
    const filter = parseAdmissionFilter(admission, input);
    return runLocked(
      (clientRepository) => clientRepository.lockClientAdmission(clientCode),
      auditContext,
      async ({ clientRepository, auditService }, client) => {
        const current = admission.validateFilter(client.filter);
        const changed = current === undefined || JSON.stringify(current) !== JSON.stringify(filter);
        if (changed && !(await clientRepository.updateAdmission(client.clientCode, { admissionFilter: filter }))) {
          throw new Error("Locked Client disappeared during admission policy save");
        }
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.admission.save",
            clientAuditTarget(client),
            { changed, enabled: client.enabled },
            auditContext,
          ),
        );
        return { result: { changed, result: { enabled: client.enabled, filter } } };
      },
    );
  }

  function setAdmissionEnabled(clientCode: string, enabled: boolean, auditContext?: AdminAuditContext) {
    const admission = requireBusinessClient(clientCode);
    return runLocked(
      (clientRepository) => clientRepository.lockClientAdmission(clientCode),
      auditContext,
      async ({ clientRepository, auditService }, client) => {
        if (enabled && admission.validateFilter(client.filter) === undefined) {
          throw new BadRequestError("开启应用准入前须保存有效条件");
        }
        const changed = client.enabled !== enabled;
        if (changed && !(await clientRepository.updateAdmission(client.clientCode, { admissionEnabled: enabled }))) {
          throw new Error("Locked Client disappeared during admission policy state update");
        }
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.admission.enabled",
            clientAuditTarget(client),
            { changed, enabled },
            auditContext,
          ),
        );
        return { result: { changed, result: { enabled } } };
      },
    );
  }

  async function previewAdmission(clientCode: string, userId: number, input: unknown) {
    const admission = requireBusinessClient(clientCode);
    const filter = parseAdmissionFilter(admission, input);
    if ((await deps.clientRepository.getAdmission(clientCode)) === null) throw new ClientNotFoundError();
    try {
      const subjectIdentifier = await deps.clientRepository.findSubjectIdentifier(userId);
      const status =
        subjectIdentifier === null
          ? "unavailable"
          : await admission.evaluate({ clientCode, subjectIdentifier, filter });
      return { status };
    } catch {
      return { status: "unavailable" } as const;
    }
  }

  return {
    searchClientsForAdmin,
    getClientDetailByCode,
    createClient,
    updateClient,
    updateClientStatus,
    deleteClient,
    sso: {
      detail: ssoDetail,
      save: saveSso,
      selectProtocol,
      setEnabled: setSsoEnabled,
      rotateSecret,
      readSecret,
      deleteClient,
    },
    admission: {
      detail: admissionDetail,
      save: saveAdmission,
      setEnabled: setAdmissionEnabled,
      preview: previewAdmission,
    },
  };
}

export type ClientAdmin<Filter extends ClientAdmissionFilter = ClientAdmissionFilter> = ReturnType<
  typeof createClientAdmin<Filter>
>;
export type ClientSsoService = ClientAdmin["sso"];
export type ClientAdmissionService<Filter extends ClientAdmissionFilter = ClientAdmissionFilter> =
  ClientAdmin<Filter>["admission"];
