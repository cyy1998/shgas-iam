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
import { EmploymentNotEditableError } from "@backend/directory/domain/employment/errors";
import { createEmploymentAssignmentLifecycleParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { type AuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import { buildEmploymentAudit } from "./audit";
import {
  assertEmploymentMutationScope,
  assertEmploymentOrganizationScope,
  throwMissingEmployment,
} from "./organization-scope";
import type { EmploymentRepository } from "./postgres";
import { createEmploymentOrganizationReader, createEmploymentRepository } from "./postgres";
import {
  assertEnabledEmploymentOrganization,
  assertEnabledEmploymentPosition,
  assertOpenEmploymentRelationshipAvailable,
} from "./target-prechecks";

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
    "lockEmploymentById" | "getEmploymentParents" | "getOpenEmploymentByUserOrgPosId" | "updateEmploymentRecord"
  >;
  organizationReader: {
    isOrganizationDescendantOf: (descendantOrgId: number, ancestorOrgCode: string) => Promise<boolean>;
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
      const locked = await tx.employmentStore.lockEmploymentById(input.employmentId);
      const action = input.command === "pause" ? "admin.employment.pause" : "admin.employment.resume";
      if (locked === null) {
        throwMissingEmployment({ authorization, operationId: action, resourceIdentifier: input.employmentId });
      }
      const employment = locked;
      assertEmploymentMutationScope({
        authorization,
        operationId: action,
        resourceIdentifier: employment.id,
        orgId: employment.orgId,
      });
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
      const { organization, position } = await tx.employmentStore.getEmploymentParents(
        employment.orgId,
        employment.posId,
      );
      assertEnabledEmploymentOrganization(organization);
      assertEnabledEmploymentPosition(position);
      await assertEmploymentOrganizationScope(
        tx.organizationReader,
        organization.id,
        input.expectedAncestorOrgCode,
        "任职组织不属于期望组织范围",
      );

      await assertOpenEmploymentRelationshipAvailable(tx.employmentStore, employment, employment.id);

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
