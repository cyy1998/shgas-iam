import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import type { EmploymentLifecycleDocumentChange } from "@backend/directory/assignment-resolution/employment-lifecycle";
import {
  endLockedEmployments,
  updateLockedEmployment,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { OrganizationResponsibilityAssignmentWriteTarget } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { getEmploymentDate, getEmploymentStatusForDate } from "@backend/directory/domain/employment/employment-date";
import {
  EmploymentAlreadyExistsError,
  EmploymentNotEditableError,
  EmploymentNotFoundError,
  PositionNotFoundError,
} from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { assertEmploymentOrganizationScope } from "@backend/directory/employment/internal/organization-scope";
import { createEmploymentAssignmentLifecycleParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus, OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import type { EmploymentRepository } from "./postgres";
import { createEmploymentOrganizationReader, createEmploymentRepository } from "./postgres";

type ChangeEmploymentAvailabilityInput =
  | {
      command: "pause";
      employmentId: number;
    }
  | {
      command: "resume";
      employmentId: number;
      expectedAncestorOrgCode: string;
    };

interface ChangeEmploymentAvailabilityOptions {
  auditContext?: AdminAuditContext;
  authorization?: AdminEmploymentAuthorization;
}

export interface ChangeEmploymentAvailabilityParticipants {
  employmentStore: Pick<
    EmploymentRepository,
    "lockEmploymentLifecycleContextById" | "getOpenEmploymentByUserOrgPosId" | "updateEmploymentRecord"
  >;
  organizationReader: {
    isOrganizationDescendantOf: (descendantOrgCode: string, ancestorOrgCode: string) => Promise<boolean>;
  };
  auditLogWriter: AuditLogWriter;
  responsibilityParentLifecycle: {
    lockAssignmentsForEmployment: (input: {
      employmentId: number;
      command: "pause" | "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    endOpenAssignmentsForEmployment: (input: {
      action: "resume";
      employmentId: number;
      endTime: Date;
      auditContext?: AdminAuditContext;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    }) => Promise<boolean>;
    pauseEnabledAssignmentsForEmployment: (input: {
      employmentId: number;
      auditContext?: AdminAuditContext;
      selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    }) => Promise<boolean>;
  };
}

export function bindChangeEmploymentAvailabilityParticipants(tx: SourceTx): ChangeEmploymentAvailabilityParticipants {
  const auditLogWriter = createAdminAuditWriter(createAuditRepository(tx.db));
  return {
    employmentStore: createEmploymentRepository(tx.db),
    organizationReader: createEmploymentOrganizationReader(tx.db),
    responsibilityParentLifecycle: createEmploymentAssignmentLifecycleParticipant({
      assignmentStore: createOrganizationResponsibilityAssignmentLifecycleStore(tx.db),
      auditLogWriter,
    }),
    auditLogWriter,
  };
}

export function createChangeEmploymentAvailabilityUseCase(
  deps: AdminSourceCommandDeps,
  bind = bindChangeEmploymentAvailabilityParticipants,
) {
  const mutation = createAdminMutation(deps.uow);
  async function execute(input: ChangeEmploymentAvailabilityInput, options: ChangeEmploymentAvailabilityOptions = {}) {
    const { auditContext, authorization } = options;
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx);
      const context = await tx.employmentStore.lockEmploymentLifecycleContextById(input.employmentId);
      if (context === null) {
        if (authorization?.kind === "scoped") {
          authorization.denyMutation({
            operationId: input.command === "pause" ? "admin.employment.pause" : "admin.employment.resume",
            resourceIdentifier: input.employmentId,
            reason: "RESOURCE_OUT_OF_SCOPE",
            concealExistence: true,
          });
        }
        throw new EmploymentNotFoundError();
      }
      const { employment } = context;
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(employment.orgId)) {
        authorization.denyMutation({
          operationId: input.command === "pause" ? "admin.employment.pause" : "admin.employment.resume",
          resourceIdentifier: employment.id,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      const action = input.command === "pause" ? "admin.employment.pause" : "admin.employment.resume";
      async function recordAvailabilityChange(
        details: Record<string, unknown>,
        documentChanges: readonly EmploymentLifecycleDocumentChange[],
        eventTime?: Date,
      ) {
        await tx.auditLogWriter.recordAuditLog(
          buildEmploymentAudit(action, employment, details, auditContext, eventTime),
        );
        await deps.recordUserDocumentChanges(sourceTx, documentChanges);
      }

      const noOpStatus = input.command === "pause" ? EmploymentStatus.Pause : EmploymentStatus.Enable;
      if (employment.status === noOpStatus) {
        await tx.auditLogWriter.recordAuditLog(
          buildEmploymentAudit(
            action,
            employment,
            {
              changed: false,
              fromStatus: employment.status,
              toStatus: employment.status,
            },
            auditContext,
          ),
        );
        return { changed: false, result: null };
      }
      if (input.command === "pause") {
        if (!isOpenEmploymentStatus(employment.status)) {
          throw new EmploymentNotEditableError("当前任职状态不允许暂停");
        }
        const selectedAssignments = await tx.responsibilityParentLifecycle.lockAssignmentsForEmployment({
          employmentId: employment.id,
          command: "pause",
        });
        const { documentChanges, ...change } = await updateLockedEmployment(tx.employmentStore, {
          employment,
          status: EmploymentStatus.Pause,
          pauseSelectedAssignments: () =>
            tx.responsibilityParentLifecycle.pauseEnabledAssignmentsForEmployment({
              auditContext,
              employmentId: employment.id,
              selectedAssignments,
            }),
        });
        await recordAvailabilityChange(change, documentChanges);
        return { changed: true, result: null };
      }

      if (employment.status !== EmploymentStatus.Pause) {
        throw new EmploymentNotEditableError("当前任职状态不允许恢复");
      }
      if (
        context.organization === null ||
        context.organization.status !== OrganizationStatus.Enable ||
        context.organization.isDelete
      ) {
        throw new OrganizationNotFoundError("组织未启用或不存在");
      }
      if (context.position === null || context.position.status !== PositionStatus.Enable || context.position.isDelete) {
        throw new PositionNotFoundError("岗位未启用或不存在");
      }
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        context.organization.orgCode,
        input.expectedAncestorOrgCode,
        "任职组织不属于期望组织范围",
      );

      const conflict = await tx.employmentStore.getOpenEmploymentByUserOrgPosId(
        employment.userId,
        employment.orgId,
        employment.posId,
        employment.id,
      );
      if (conflict !== null) {
        throw new EmploymentAlreadyExistsError();
      }

      let instant = deps.clock.nowDate();
      let operationDate = getEmploymentDate(instant);
      let status = getEmploymentStatusForDate(employment, operationDate);
      const selectedAssignments =
        status === EmploymentStatus.Disable
          ? await tx.responsibilityParentLifecycle.lockAssignmentsForEmployment({
              employmentId: employment.id,
              command: "end",
            })
          : undefined;
      if (selectedAssignments) {
        instant = deps.clock.nowDate();
        operationDate = getEmploymentDate(instant);
        status = getEmploymentStatusForDate(employment, operationDate);
      }
      if (status === EmploymentStatus.Disable) {
        if (!selectedAssignments) throw new Error("Employment resume requires a locked Assignment selection");
        const {
          documentChanges,
          endedEmployments: [ended],
        } = await endLockedEmployments(tx.employmentStore, {
          userId: employment.userId,
          employments: [employment],
          operationDate,
          endSelectedAssignments: () =>
            tx.responsibilityParentLifecycle.endOpenAssignmentsForEmployment({
              action: "resume",
              auditContext,
              employmentId: employment.id,
              endTime: instant,
              selectedAssignments,
            }),
        });
        if (!ended) throw new Error("Locked Employment resume did not end the selected row");
        await recordAvailabilityChange(
          {
            changed: true,
            fromStatus: ended.fromStatus,
            toStatus: ended.toStatus,
            previousPeriod: ended.previousPeriod,
            finalPeriod: ended.finalPeriod,
          },
          documentChanges,
          instant,
        );
      } else {
        const { documentChanges, ...change } = await updateLockedEmployment(tx.employmentStore, {
          employment,
          status,
        });
        await recordAvailabilityChange(change, documentChanges, instant);
      }
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return { execute };
}

export type ChangeEmploymentAvailabilityUseCase = ReturnType<typeof createChangeEmploymentAvailabilityUseCase>;
