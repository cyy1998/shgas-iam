import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { isOpenEmploymentStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import { assertEmploymentMutationScope, throwMissingEmployment } from "./organization-scope";
import type { EmploymentRepository } from "./postgres";
import { createEmploymentRepository } from "./postgres";
import { clearLockedPrimaryEmployments, lockPrimaryEmploymentSelection } from "./primary-selection";

type ManagePrimaryEmploymentInput =
  | {
      command: "set";
      employmentId: number;
    }
  | {
      command: "clear";
      employmentId: number;
    };

interface ManagePrimaryEmploymentOptions {
  authorization?: AdminEmploymentAuthorization;
  auditContext?: AdminAuditContext;
}

interface ManagePrimaryEmploymentParticipants {
  employmentStore: Pick<
    EmploymentRepository,
    "lockEmploymentById" | "selectEmploymentAndOpenPrimaryIds" | "lockEmploymentsByIds" | "updateEmploymentRecord"
  >;
  auditLogWriter: AuditLogWriter;
}

export function bindManagePrimaryEmploymentParticipants(tx: SourceTx): ManagePrimaryEmploymentParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    employmentStore: createEmploymentRepository(tx.db),
    auditLogWriter,
  };
}

export function createManagePrimaryEmploymentUseCase(
  deps: Omit<AdminSourceCommandDeps, "clock">,
  bind = bindManagePrimaryEmploymentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: ManagePrimaryEmploymentInput, options: ManagePrimaryEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    const operationId = input.command === "set" ? "admin.employment.setPrimary" : "admin.employment.clearPrimary";
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const target = { authorization, operationId, resourceIdentifier: input.employmentId } as const;
      const selected =
        input.command === "set" ? await lockPrimaryEmploymentSelection(tx.employmentStore, input.employmentId) : [];
      const employment =
        input.command === "set"
          ? selected.find((row) => row.id === input.employmentId)
          : await tx.employmentStore.lockEmploymentById(input.employmentId);
      if (employment == null || employment.isDelete) throwMissingEmployment(target);
      assertEmploymentMutationScope({ ...target, orgId: employment.orgId });
      if (!isOpenEmploymentStatus(employment.status)) {
        throw new EmploymentNotEditableError("已结束任职不能调整主任职");
      }

      const nextPrimary = input.command === "set";
      const changed = employment.isPrimary !== nextPrimary;
      const clearedPrimaryEmploymentIds =
        changed && nextPrimary ? await clearLockedPrimaryEmployments(tx.employmentStore, selected, employment.id) : [];
      if (changed) {
        const updated = await tx.employmentStore.updateEmploymentRecord(employment.id, { isPrimary: nextPrimary });
        if (updated == null) throw new Error("Locked Employment primary update returned no row");
      }
      await tx.auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          nextPrimary ? "admin.employment.set_primary" : "admin.employment.clear_primary",
          employment,
          { changed, primary: nextPrimary, clearedPrimaryEmploymentIds },
          auditContext,
        ),
      );
      if (changed) {
        await deps.recordUserDocumentChanges(sourceTx, [{ kind: "employment", userId: employment.userId }]);
      }
      return { changed, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type ManagePrimaryEmploymentUseCase = ReturnType<typeof createManagePrimaryEmploymentUseCase>;
