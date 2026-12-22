import { randomUUID } from "node:crypto";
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
import {
  type ClientSsoSecretPepperConfig,
  generateClientSsoSecret,
  hashClientSsoSecret,
} from "@backend/platform/runtime/client-sso-secret";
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
import { CONFLICT } from "@iam/contracts-core/http";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { z } from "zod";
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
import {
  ClientSsoRotateSchema,
  ClientSsoSaveSchema,
  ClientSsoSelectSchema,
  IssuedClientSsoSecretSchema,
  toClientSsoAdminDto,
  toClientSsoSecretState,
} from "./sso-schema";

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
  revokeClientSessionsByClientCode?: (tx: SourceTx["db"], clientCode: string) => Promise<unknown>;
  admission?: ClientAdminAdmissionDeps<Filter>;
  clientSsoSecretPeppers: ClientSsoSecretPepperConfig;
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

type ClientAdminTransaction = ReturnType<typeof bindClientAdminTransaction>;

export function createClientAdmin<Filter extends ClientAdmissionFilter = ClientAdmissionFilter>(
  deps: ClientAdminDeps<Filter>,
  bind = bindClientAdminTransaction,
) {
  async function issueSecret(repository: ClientRepository, clientCode: string, createdAt: string) {
    const issued = IssuedClientSsoSecretSchema.parse({
      secret: generateClientSsoSecret(),
      credentialId: randomUUID(),
      createdAt,
    });
    await repository.insertSsoSecret({
      clientCode,
      credentialId: issued.credentialId,
      createdAt,
      ...hashClientSsoSecret(deps.clientSsoSecretPeppers, clientCode, issued.secret),
    });
    return issued;
  }

  function runLocked<T, Locked extends ClientCacheInvalidationTarget>(
    lock: (clientRepository: ClientRepository) => Promise<Locked | null>,
    auditContext: AdminAuditContext | undefined,
    mutate: (
      tx: ClientAdminTransaction,
      client: Locked,
      db: SourceTx["db"],
    ) => Promise<{
      result: T;
      updated?: ClientCacheInvalidationTarget;
    }>,
  ) {
    return deps.uow.transaction(async (rawTx) => {
      const tx = bind(rawTx);
      const existing = await lock(tx.clientRepository);
      if (existing === null) throw new ClientNotFoundError("客户端不存在");
      const outcome = await mutate(tx, existing, rawTx.db);
      registerClientCacheInvalidation(rawTx.afterCommit, deps.clientCache, existing, outcome.updated ?? existing);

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
    const termination = deps.revokeClientSessionsByClientCode;
    if (!termination) throw new Error("Client session termination must be configured");
    return runLocked(
      (clientRepository) => clientRepository.lockClient(clientCode, true),
      auditContext,
      async ({ clientRepository, auditService }, client, db) => {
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
        await termination(db, client.clientCode);
        return { result: { changed, result: null } };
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
        const fieldsChanged = Object.entries(patch).some(([key, value]) => {
          const current =
            key === "ssoConfig" && client.ssoConfig !== null
              ? normalizeClientSsoConfig(client.ssoConfig)
              : client[key as keyof AdminClientRecord];
          return JSON.stringify(current) !== JSON.stringify(value);
        });
        const protocolMutation = patch.ssoConfig !== undefined || patch.ssoEnabled !== undefined;
        const slots = protocolMutation ? await clientRepository.listActiveSsoSlots(clientCode) : [];
        const ssoSecretState = toClientSsoSecretState(slots);
        const config = patch.ssoConfig ?? (patch.ssoEnabled ? client.ssoConfig : null);
        const requiresSecret =
          config &&
          (config.protocol === ClientSsoProtocol.CustomSso || config.clientType === OidcClientType.Confidential);
        const issuedSecret =
          requiresSecret && !ssoSecretState.current
            ? await issueSecret(clientRepository, clientCode, new Date().toISOString())
            : null;
        if (issuedSecret)
          ssoSecretState.current = { credentialId: issuedSecret.credentialId, createdAt: issuedSecret.createdAt };
        const changed = fieldsChanged || issuedSecret !== null;
        const result = fieldsChanged ? await clientRepository.updateSsoFields(client.clientCode, patch) : client;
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
                changedFields: Object.keys(patch),
                ...(issuedSecret ? { credentialId: issuedSecret.credentialId } : {}),
              },
              auditContext,
            ),
          );
        }
        return {
          result: {
            changed,
            ...toClientSsoAdminDto(result),
            hasSsoSecret: protocolMutation ? ssoSecretState.current !== null : result.hasSsoSecret,
            ssoSecretState,
            issuedSecret,
          },
          updated: result,
        };
      },
    );
  }

  function selectProtocol(clientCode: string, config: ClientSsoConfig | null, context?: AdminAuditContext) {
    const parsed = ClientSsoSelectSchema.parse({ config }).config;
    const normalized = parsed === null ? null : normalizeClientSsoConfig(parsed);
    return writeSso(
      clientCode,
      "admin.client.sso_select",
      true,
      () => ({
        ssoConfig: normalized,
        ...(normalized === null ? { ssoEnabled: false } : {}),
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
        return { ssoEnabled: enabled };
      },
      context,
    );
  }

  function saveSso(clientCode: string, input: ClientSsoSave, context?: AdminAuditContext) {
    const patch = ClientSsoSaveSchema.parse(input);
    return writeSso(clientCode, "admin.client.update", patch.status !== undefined, () => patch, context).then(
      (detail) => ({ changed: detail.changed, result: toClientSsoAdminDto(detail) }),
    );
  }

  function rotateSecret(input: z.input<typeof ClientSsoRotateSchema>, context?: AdminAuditContext) {
    const { clientCode, overlapHours, forceReplacePrevious } = ClientSsoRotateSchema.parse(input);
    return runLocked(
      (repository) => repository.lockClient(clientCode),
      context,
      async ({ clientRepository, auditService }, client) => {
        const slots = await clientRepository.listActiveSsoSlots(clientCode);
        const current = slots.find((row) => row.slot === "current");
        const previous = slots.find((row) => row.slot === "previous");
        const now = new Date();
        const createdAt = now.toISOString();
        const forcedOverlapReplace = !!previous?.expiresAt && Date.parse(previous.expiresAt) > now.getTime();
        if (forcedOverlapReplace && !forceReplacePrevious) {
          throw new CustomError("旧密钥仍在重叠期内，请确认是否立即撤销并替换", {
            code: DirectoryErrorCode.AdminClientSsoSecretOverlapActive,
            httpStatus: CONFLICT,
          });
        }
        if (previous) await clientRepository.revokeSsoSecrets(clientCode, createdAt, "previous");
        const expiresAt = new Date(now.getTime() + overlapHours * 3600_000).toISOString();
        if (current) await clientRepository.demoteSsoSecret(current.credentialId, expiresAt);
        const issued = await issueSecret(clientRepository, clientCode, createdAt);
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.sso_secret_rotate",
            clientAuditTarget(client),
            {
              credentialId: issued.credentialId,
              previousCredentialId: current?.credentialId ?? null,
              overlapHours,
              forcedOverlapReplace,
            },
            context,
          ),
        );
        return {
          result: { ...issued, previousCredential: current ? { credentialId: current.credentialId, expiresAt } : null },
        };
      },
    );
  }

  function revokePreviousSecret({ clientCode }: { clientCode: string }, context?: AdminAuditContext) {
    return runLocked(
      (repository) => repository.lockClient(clientCode),
      context,
      async ({ clientRepository, auditService }, client) => {
        const now = new Date();
        const [previous] = await clientRepository.revokeSsoSecrets(clientCode, now.toISOString(), "previous");
        const credentialId =
          previous?.expiresAt && Date.parse(previous.expiresAt) > now.getTime() ? previous.credentialId : null;
        if (credentialId)
          await auditService.recordAuditLog(
            buildAdminResourceAudit(
              "admin.client.sso_secret_revoke_previous",
              clientAuditTarget(client),
              { credentialId },
              context,
            ),
          );
        return { result: { revoked: credentialId !== null, credentialId } };
      },
    );
  }

  function revokeAllSecrets({ clientCode }: { clientCode: string }, context?: AdminAuditContext) {
    return runLocked(
      (repository) => repository.lockClient(clientCode),
      context,
      async ({ clientRepository, auditService }, client) => {
        const now = new Date();
        const revoked = await clientRepository.revokeSsoSecrets(clientCode, now.toISOString(), "all");
        const activeRevoked = revoked.filter(
          (row) => row.expiresAt === null || Date.parse(row.expiresAt) > now.getTime(),
        );
        await auditService.recordAuditLog(
          buildAdminResourceAudit(
            "admin.client.sso_secret_revoke_all",
            clientAuditTarget(client),
            {
              revokedCredentialIds: activeRevoked.map((row) => row.credentialId),
            },
            context,
          ),
        );
        return { result: { revokedCount: activeRevoked.length } };
      },
    );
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
      revokePreviousSecret,
      revokeAllSecrets,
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
