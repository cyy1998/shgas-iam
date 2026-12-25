import { type DeletionConfirmation, endConfirmedRelationships } from "@backend/directory/admin/confirmed-deletion";
import { DeletionPreviewExpiredError, previewDeletionImpact } from "@backend/directory/admin/deletion-impact";
import { adminAuditTransactionOptions, createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminAuthorizedOperation } from "@backend/directory/authorization/admin";
import { createCustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { prepareCustomAttributeWrite } from "@backend/directory/custom-attribute/values";
import { PositionNotFoundError } from "@backend/directory/domain/employment/errors";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { SourceTx } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { type AdminAuditContext, createAdminAuditWriter } from "@backend/platform/runtime/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { PositionStatus } from "@iam/contracts-core";
import {
  type PositionCreateDto,
  PositionCreateDtoSchema,
  type PositionDetail,
  PositionDtoSchema,
  PositionHasEmploymentError,
  type PositionUpdateDto,
  PositionUpdateDtoSchema,
  type PositionUpdateValues,
} from "./admin-schema";
import { buildPositionAudit } from "./internal/audit";
import { createPositionRepository } from "./internal/postgres";

export type PositionCommandDeps = AdminSourceCommandDeps;

export function bindPositionParticipants(tx: SourceTx, source: PositionCommandDeps) {
  return {
    positionRepository: createPositionRepository(tx.db),
    customAttributeDefinitions: createCustomAttributeRepository(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: readonly UserDocumentSourceChange[]) => source.recordUserDocumentChanges(tx, changes),
    },
  };
}

export function createPositionCommands(deps: PositionCommandDeps, bind = bindPositionParticipants) {
  const mutation = createAdminMutation(deps.uow);

  async function setPosition(positionCreateDto: PositionCreateDto, auditContext?: AdminAuditContext) {
    const { customAttributes, ...normalizedInput } = PositionCreateDtoSchema.parse(positionCreateDto);
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const attributes = await prepareCustomAttributeWrite(
        tx.customAttributeDefinitions,
        "position",
        {},
        customAttributes,
      );
      const created = await tx.positionRepository.setPosition({
        ...normalizedInput,
        ...(attributes.changes.length > 0 ? { customAttributes: attributes.values } : {}),
      });
      if (created === null) throw new Error("Position insert returned no row");
      await tx.auditService.recordAuditLog(
        buildPositionAudit(
          "admin.position.create",
          created,
          {
            changed: true,
            description: normalizedInput.description ?? null,
            ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
          },
          auditContext,
        ),
      );
      return {
        changed: true,
        result: {
          ...PositionDtoSchema.parse(created),
          ...(attributes.changes.length > 0 ? { customAttributes: attributes.values } : {}),
        },
      };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updatePosition(
    posCode: string,
    data: PositionUpdateDto,
    auditContext?: AdminAuditContext,
    action = "admin.position.update",
  ) {
    const { customAttributes, ...normalizedPatch } = PositionUpdateDtoSchema.parse(data);
    if (
      Object.keys(customAttributes ?? {}).length === 0 &&
      !Object.values(normalizedPatch).some((value) => value !== undefined)
    )
      throw new BadRequestError("至少提交一个岗位更新字段");
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const existing = await tx.positionRepository.lockPositionByCode(posCode, "edit");
      if (existing === null) throw new PositionNotFoundError();
      const attributes = await prepareCustomAttributeWrite(
        tx.customAttributeDefinitions,
        "position",
        existing.customAttributes ?? {},
        customAttributes,
      );
      const updates: PositionUpdateValues = {};
      if (normalizedPatch.posCode !== undefined && normalizedPatch.posCode !== existing.posCode)
        updates.posCode = normalizedPatch.posCode;
      if (normalizedPatch.posName !== undefined && normalizedPatch.posName !== existing.posName)
        updates.posName = normalizedPatch.posName;
      if (normalizedPatch.description !== undefined && normalizedPatch.description !== existing.description)
        updates.description = normalizedPatch.description;
      if (normalizedPatch.status !== undefined && normalizedPatch.status !== existing.status)
        updates.status = normalizedPatch.status;
      if (attributes.changes.length > 0) updates.customAttributes = attributes.values;
      const changed = Object.keys(updates).length > 0;
      const intent = normalizedPatch.status !== undefined;
      if (!changed && !intent) return { changed: false, result: null };
      if (updates.status !== undefined && updates.status !== PositionStatus.Enable) {
        if (await tx.positionRepository.hasOpenEmployments(existing.id)) {
          throw new PositionHasEmploymentError();
        }
      }
      if (changed) {
        const updated = await tx.positionRepository.updatePositionByCode(posCode, updates);
        if (updated === null) throw new Error("Locked Position update returned no row");
      }
      await tx.auditService.recordAuditLog(
        buildPositionAudit(
          action,
          {
            ...existing,
            posCode: normalizedPatch.posCode ?? existing.posCode,
            posName: normalizedPatch.posName ?? existing.posName,
            status: normalizedPatch.status ?? existing.status,
          },
          {
            patch: normalizedPatch,
            ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
            previousPosCode: posCode,
            changed,
          },
          auditContext,
        ),
      );
      if (changed) {
        await tx.userDocumentInvalidation.recordChanges([{ kind: "position", positionId: existing.id }]);
      }
      return { changed, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updatePositionStatus(posCode: string, status: PositionStatus, auditContext?: AdminAuditContext) {
    return await updatePosition(posCode, { status }, auditContext, "admin.position.status_update");
  }

  function target(existing: Omit<PositionDetail, "employments">) {
    return {
      kind: "position",
      id: existing.id,
      code: existing.posCode,
      name: existing.posName,
      status: existing.status,
      updateTime: existing.updateTime,
    } as const;
  }

  async function previewDelete(input: { posCode: string; targetId: number }, authorization: AdminAuthorizedOperation) {
    return previewDeletionImpact(deps.uow, authorization, async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const existing = await tx.positionRepository.getPositionByCode(input.posCode);
      if (!existing) throw new PositionNotFoundError();
      if (existing.id !== input.targetId) throw new DeletionPreviewExpiredError();
      return target(existing);
    });
  }

  function confirmDelete(
    input: { posCode: string; targetId: number; version: string },
    auditContext: AdminAuditContext,
    authorization: AdminAuthorizedOperation,
  ) {
    return runDelete(input.posCode, auditContext, { ...input, auditContext, authorization });
  }

  function deletePosition(posCode: string, auditContext?: AdminAuditContext) {
    return runDelete(posCode, auditContext);
  }

  async function runDelete(posCode: string, auditContext?: AdminAuditContext, confirmation?: DeletionConfirmation) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const existing = await tx.positionRepository.lockPositionByCode(posCode);
      if (existing === null) throw new PositionNotFoundError();
      const batch = confirmation
        ? await endConfirmedRelationships(sourceTx, deps, target(existing), confirmation)
        : undefined;
      if (await tx.positionRepository.hasOpenEmployments(existing.id)) {
        throw new PositionHasEmploymentError();
      }
      const deleted = await tx.positionRepository.softDeletePositionByCode(posCode);
      if (deleted === null) throw new Error("Locked Position delete returned no row");
      await tx.auditService.recordAuditLog(
        buildPositionAudit(
          "admin.position.delete",
          existing,
          {
            ...batch?.summary,
            deleted: true,
            changed: true,
          },
          auditContext,
          batch?.transactionTime,
        ),
      );
      await tx.userDocumentInvalidation.recordChanges([{ kind: "position", positionId: existing.id }]);
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return {
    previewDelete,
    confirmDelete,
    deletePosition,
    setPosition,
    updatePosition,
    updatePositionStatus,
  };
}

export type PositionCommands = ReturnType<typeof createPositionCommands>;
