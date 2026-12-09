import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  endLockedEmployments,
  mustPauseEmploymentAssignments,
  updateLockedEmployment,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { OrganizationResponsibilityAssignmentWriteTarget } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import {
  assertValidEmploymentPeriod,
  type EmploymentPeriod,
  getEmploymentDate,
  getEmploymentStatusForDate,
} from "@backend/directory/domain/employment/employment-date";
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import { createEmploymentAssignmentLifecycleParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { Employment } from "@backend/platform/db/schema/public";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import type { EmploymentUpdateDto } from "../admin-schema";
import { buildEmploymentAudit } from "./audit";
import { assertEmploymentMutationScope, throwMissingEmployment } from "./organization-scope";
import { type AdminEmploymentRecordUpdate, createEmploymentRepository, type EmploymentRepository } from "./postgres";

type UpdateEmploymentInput = EmploymentUpdateDto & { employmentId: number };

interface UpdateEmploymentOptions {
  authorization?: AdminEmploymentAuthorization;
  auditContext?: AdminAuditContext;
}

export interface UpdateEmploymentParticipants {
  employmentStore: Pick<EmploymentRepository, "lockEmploymentById" | "getEmploymentAuditRelations"> & {
    updateEmploymentRecord: (id: number, patch: AdminEmploymentRecordUpdate) => Promise<{ id: number } | null>;
  };
  auditLogWriter: AuditLogWriter;
  responsibilityParentLifecycle: {
    lockAssignmentsForEmployment: (input: {
      employmentId: number;
      command: "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    pauseEnabledAssignmentsForEmployment: (input: {
      action: "editPeriod";
      employmentId: number;
      eventTime: Date;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
      auditContext?: AdminAuditContext;
    }) => Promise<boolean>;
    endOpenAssignmentsForEmployment: (input: {
      action: "editPeriod";
      employmentId: number;
      endTime: Date;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
      auditContext?: AdminAuditContext;
    }) => Promise<boolean>;
  };
}

export function bindUpdateEmploymentParticipants(tx: SourceTx): UpdateEmploymentParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    employmentStore: createEmploymentRepository(tx.db),
    responsibilityParentLifecycle: createEmploymentAssignmentLifecycleParticipant({
      assignmentStore: createOrganizationResponsibilityAssignmentLifecycleStore(tx.db),
      auditLogWriter,
    }),
    auditLogWriter,
  };
}

export function createUpdateEmploymentUseCase(deps: AdminSourceCommandDeps, bind = bindUpdateEmploymentParticipants) {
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

      let periodChange: Awaited<ReturnType<typeof persistPeriod>>;
      if (period && (period.startTime !== employment.startTime || period.endTime !== employment.endTime)) {
        assertValidEmploymentPeriod(period);
        periodChange = await persistPeriod(tx, employment, period, descriptionPatch, deps.clock, auditContext);
      }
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
          periodChange?.observedAt,
        ),
      );
      await deps.recordUserDocumentChanges(
        sourceTx,
        periodChange?.documentChanges ?? [{ kind: "employment", userId: employment.userId }],
      );
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type UpdateEmploymentUseCase = ReturnType<typeof createUpdateEmploymentUseCase>;

async function persistPeriod(
  tx: UpdateEmploymentParticipants,
  employment: Employment,
  period: EmploymentPeriod,
  descriptionPatch: { description?: string | null },
  clock: AdminSourceCommandDeps["clock"],
  auditContext: UpdateEmploymentOptions["auditContext"],
) {
  const { id: employmentId } = employment;
  const statusForDate = (date: string) =>
    getEmploymentStatusForDate(period, date, { preservePause: employment.status === EmploymentStatus.Pause });
  let operationTime = clock.nowDate();
  let operationDate = getEmploymentDate(operationTime);
  let status = statusForDate(operationDate);
  let selectedAssignments: OrganizationResponsibilityAssignmentWriteTarget[] | undefined;
  if (status === EmploymentStatus.Disable || mustPauseEmploymentAssignments(employment.status, status)) {
    // A date change can turn a pending transition into an end while waiting for an Assignment.
    selectedAssignments = await tx.responsibilityParentLifecycle.lockAssignmentsForEmployment({
      employmentId,
      command: "end",
    });
    operationTime = clock.nowDate();
    operationDate = getEmploymentDate(operationTime);
    status = statusForDate(operationDate);
  }
  const store: Pick<UpdateEmploymentParticipants["employmentStore"], "updateEmploymentRecord"> = {
    updateEmploymentRecord: (id, patch) =>
      tx.employmentStore.updateEmploymentRecord(id, { ...patch, ...descriptionPatch }),
  };

  if (status === EmploymentStatus.Disable) {
    const assignmentsToEnd = selectedAssignments;
    if (!assignmentsToEnd) throw new Error("Employment end requires a locked Assignment selection");
    const {
      documentChanges,
      endedEmployments: [ended],
    } = await endLockedEmployments(store, {
      userId: employment.userId,
      employments: [employment],
      operationDate,
      replacementStartTime: period.startTime,
      endSelectedAssignments: () =>
        tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment({
          action: "editPeriod",
          employmentId,
          endTime: operationTime,
          selectedAssignments: assignmentsToEnd,
          auditContext,
        }),
    });
    if (!ended) throw new Error("Locked Employment end did not change the selected row");
    return { ...ended, documentChanges, observedAt: operationTime };
  }

  const shouldPauseAssignments = mustPauseEmploymentAssignments(employment.status, status);
  if (shouldPauseAssignments && !selectedAssignments)
    throw new Error("Employment date change requires a locked Assignment selection");
  const assignmentsToPause = shouldPauseAssignments ? selectedAssignments : undefined;
  const result = await updateLockedEmployment(store, {
    employment,
    status,
    period,
    pauseSelectedAssignments:
      assignmentsToPause &&
      (() =>
        tx.responsibilityParentLifecycle.pauseEnabledAssignmentsForEmployment({
          action: "editPeriod",
          employmentId,
          eventTime: operationTime,
          selectedAssignments: assignmentsToPause,
          auditContext,
        })),
  });
  return result.changed ? { ...result, observedAt: operationTime } : undefined;
}
