import type { UserDocumentInvalidation } from "@backend/documents/core/user/producer";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { AdminEmploymentAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-employment-authorization.type";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildEmploymentAudit } from "@backend/surfaces/admin/services/audit/events/employment.audit";
import {
  EmploymentNotEditableError,
  EmploymentNotFoundError,
} from "@backend/surfaces/admin/services/employment/contracts";
import type { EmploymentRepository } from "@backend/surfaces/admin/services/employment/employment.repository";
import { isOpenEmploymentStatus } from "@iam/contracts-core";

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

interface ManagePrimaryEmploymentTransactionPorts {
  employmentStore: Pick<
    EmploymentRepository,
    | "getEmploymentLifecycleContextById"
    | "getOpenPrimaryEmploymentIdsByUserId"
    | "lockEmploymentsByIds"
    | "updateEmploymentRecord"
  >;
  auditLogWriter: AuditLogWriterPort;
  userDocumentInvalidation: UserDocumentInvalidation;
}

export function createManagePrimaryEmploymentUseCase(deps: {
  uow: UnitOfWorkPort<ManagePrimaryEmploymentTransactionPorts>;
}) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: ManagePrimaryEmploymentInput, options: ManagePrimaryEmploymentOptions = {}) {
    const { auditContext, authorization } = options;
    const operationId = input.command === "set" ? "admin.employment.setPrimary" : "admin.employment.clearPrimary";
    function notFound() {
      if (authorization?.kind === "scoped") {
        authorization.denyMutation({
          operationId,
          resourceIdentifier: input.employmentId,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      return new EmploymentNotFoundError();
    }
    return await mutation.transaction(async (tx) => {
      const context = await tx.employmentStore.getEmploymentLifecycleContextById(input.employmentId);
      if (context === null) {
        throw notFound();
      }

      const primaryIds =
        input.command === "set"
          ? await tx.employmentStore.getOpenPrimaryEmploymentIdsByUserId(context.employment.userId)
          : [];
      const selected = await tx.employmentStore.lockEmploymentsByIds([input.employmentId, ...primaryIds]);
      const employment = selected.find((row) => row.id === input.employmentId);
      if (employment === undefined || employment.isDelete) throw notFound();
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(employment.orgId))
        throw notFound();
      if (!isOpenEmploymentStatus(employment.status)) {
        throw new EmploymentNotEditableError("已结束任职不能调整主任职");
      }

      const nextPrimary = input.command === "set";
      const changed = employment.isPrimary !== nextPrimary;
      const clearedPrimaryEmploymentIds: number[] = [];
      if (changed && nextPrimary) {
        for (const row of selected) {
          if (row.id === employment.id || row.isDelete || !row.isPrimary || !isOpenEmploymentStatus(row.status)) {
            continue;
          }
          const updated = await tx.employmentStore.updateEmploymentRecord(row.id, { isPrimary: false });
          if (updated == null) throw new Error("Locked Employment primary update returned no row");
          clearedPrimaryEmploymentIds.push(row.id);
        }
      }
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
        await tx.userDocumentInvalidation.recordChanges([{ kind: "employment", userId: employment.userId }]);
      }
      return { changed, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type ManagePrimaryEmploymentUseCase = ReturnType<typeof createManagePrimaryEmploymentUseCase>;
