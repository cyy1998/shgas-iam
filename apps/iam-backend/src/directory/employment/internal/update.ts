import { type AdminAuditContext, adminAuditTransactionOptions } from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { createEmploymentLifecycle } from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { assertValidEmploymentPeriod } from "@backend/directory/domain/employment/employment-date";
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { isOpenEmploymentStatus } from "@iam/contracts-core";
import type { EmploymentUpdateDto } from "../admin-schema";
import { buildEmploymentAudit } from "./audit";
import { assertEmploymentMutationScope, throwMissingEmployment } from "./organization-scope";

import { bindEmploymentParticipants, type EmploymentParticipants } from "./participants";
import type { AdminEmploymentRecordUpdate } from "./postgres";

type UpdateEmploymentInput = EmploymentUpdateDto & { employmentId: number };

interface UpdateEmploymentOptions {
  authorization?: AdminEmploymentAuthorization;
  auditContext?: AdminAuditContext;
}

type UpdateEmploymentParticipants = Pick<EmploymentParticipants, "assignmentStore" | "auditLogWriter"> & {
  employmentStore: Pick<
    EmploymentParticipants["employmentStore"],
    "lockEmploymentById" | "getEmploymentAuditRelations"
  > & {
    updateEmploymentRecord: (id: number, patch: AdminEmploymentRecordUpdate) => Promise<{ id: number } | null>;
  };
};

export function createUpdateEmploymentUseCase(
  deps: AdminSourceCommandDeps,
  bind: (tx: SourceTx) => UpdateEmploymentParticipants = bindEmploymentParticipants,
) {
  const mutation = createAdminMutation(deps.uow);

  async function execute(input: UpdateEmploymentInput, options: UpdateEmploymentOptions = {}) {
    const { employmentId, description, startTime, endTime } = input;
    const { auditContext, authorization } = options;
    const editsPeriod = startTime !== undefined || endTime !== undefined;
    if (!editsPeriod && description === undefined) throw new BadRequestError("至少提交一个任职更新字段");

    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const employment = await tx.employmentStore.lockEmploymentById(employmentId, { requireRelations: true });
      const target = {
        authorization,
        operationId: "admin.employment.update",
        resourceIdentifier: employmentId,
      } as const;
      if (employment === null) throwMissingEmployment(target);
      assertEmploymentMutationScope({ ...target, orgId: employment.orgId });
      if (!isOpenEmploymentStatus(employment.status)) throw new EmploymentNotEditableError();

      const descriptionChanged = description !== undefined && description !== employment.description;
      const descriptionPatch = descriptionChanged ? { description } : {};
      const period = editsPeriod
        ? {
            startTime: startTime === undefined ? employment.startTime : startTime,
            endTime: endTime === undefined ? employment.endTime : endTime,
          }
        : undefined;

      let periodTransition:
        | Awaited<ReturnType<ReturnType<typeof createEmploymentLifecycle>["changeForDate"]>>
        | undefined;
      if (period && (period.startTime !== employment.startTime || period.endTime !== employment.endTime)) {
        assertValidEmploymentPeriod(period);
        const lifecycle = createEmploymentLifecycle({ ...tx, clock: deps.clock }, { kind: "admin", auditContext });
        periodTransition = await lifecycle.changeForDate(employment, {
          action: "editPeriod",
          period,
          ...descriptionPatch,
        });
      }
      const periodChange = periodTransition?.change;
      if (!descriptionChanged && !periodChange) return { changed: false, result: null };

      if (!periodChange) {
        const updated = await tx.employmentStore.updateEmploymentRecord(employmentId, descriptionPatch);
        if (updated == null) throw new Error("Locked Employment update returned no row");
      }
      const relations = await tx.employmentStore.getEmploymentAuditRelations(employment);
      await tx.auditLogWriter.recordAuditLog(
        buildEmploymentAudit(
          "admin.employment.update",
          { ...employment, ...relations },
          {
            changed: true,
            patch: { ...descriptionPatch, ...(periodChange ? periodChange.finalPeriod : {}) },
            ...(periodChange && {
              cause: "editPeriod",
              fromStatus: periodChange.fromStatus,
              toStatus: periodChange.toStatus,
              previousPeriod: periodChange.previousPeriod,
              finalPeriod: periodChange.finalPeriod,
            }),
          },
          auditContext,
          periodTransition?.observedAt,
        ),
      );
      await deps.recordUserDocumentChanges(
        sourceTx,
        periodTransition?.documentChanges ?? [{ kind: "employment", userId: employment.userId }],
      );
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type UpdateEmploymentUseCase = ReturnType<typeof createUpdateEmploymentUseCase>;
