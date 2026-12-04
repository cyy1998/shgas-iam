import { type AdminAuditContext, buildAdminResourceAudit } from "@backend/directory/admin/audit";
import {
  buildResponsibilityAssignmentCascadeAuditDetails,
  endLockedResponsibilityAssignments,
  type OrganizationResponsibilityAssignmentLifecycleChange,
  type OrganizationResponsibilityAssignmentWriteTarget,
  type ResponsibilityAssignmentCascadeCause,
} from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityParentLifecycleGuard } from "@backend/directory/assignment-resolution/organization-responsibility/parent-lifecycle";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import { OrganizationResponsibilityAssignmentStatus } from "@iam/contracts-core";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS } from "@iam/contracts-directory";

export interface CreateOrganizationResponsibilityParentLifecycleParticipantDeps {
  assignmentStore: {
    lockAssignmentsForEmployments: (input: {
      employmentIds: readonly number[];
      command: "pause" | "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    lockAssignmentsForEmployment: (input: {
      employmentId: number;
      command: "pause" | "end";
    }) => Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
    updateLockedAssignmentLifecycle: (input: {
      assignment: OrganizationResponsibilityAssignmentWriteTarget;
      status: OrganizationResponsibilityAssignmentStatus;
      endTime: Date | null;
    }) => Promise<OrganizationResponsibilityAssignmentLifecycleChange>;
    hasOpenAssignmentTargetingOrganizationSubtree: (organizationId: number) => Promise<boolean>;
  };
  auditLogWriter: AuditLogWriter;
}

async function recordCascade(
  auditLogWriter: AuditLogWriter,
  changes: readonly OrganizationResponsibilityAssignmentLifecycleChange[],
  action: (typeof ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS)["pause" | "end"],
  cause: ResponsibilityAssignmentCascadeCause,
  auditContext?: AdminAuditContext,
  eventTime?: Date,
) {
  for (const change of changes) {
    await auditLogWriter.recordAuditLog(
      buildAdminResourceAudit(
        action,
        { type: "organization_responsibility_assignment", id: change.id },
        buildResponsibilityAssignmentCascadeAuditDetails(change, cause),
        auditContext,
        eventTime,
      ),
    );
  }
  return changes.length > 0;
}

export function createEmploymentAssignmentEndParticipant(deps: {
  assignmentStore: Pick<
    CreateOrganizationResponsibilityParentLifecycleParticipantDeps["assignmentStore"],
    "lockAssignmentsForEmployment" | "updateLockedAssignmentLifecycle"
  >;
  auditLogWriter: AuditLogWriter;
}) {
  async function endOpenAssignmentsForEmployment(input: {
    action: "end" | "transfer" | "resume" | "editPeriod";
    employmentId: number;
    selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    endTime: Date;
    auditContext?: AdminAuditContext;
  }) {
    const changes = await endLockedResponsibilityAssignments(deps.assignmentStore, input);
    return await recordCascade(
      deps.auditLogWriter,
      changes,
      ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS.end,
      { kind: "employment", action: input.action, employmentId: input.employmentId },
      input.auditContext,
      input.endTime,
    );
  }
  return {
    lockAssignmentsForEmployment: deps.assignmentStore.lockAssignmentsForEmployment,
    endOpenAssignmentsForEmployment,
  };
}

export function createEmploymentAssignmentLifecycleParticipant(
  deps: Parameters<typeof createEmploymentAssignmentEndParticipant>[0],
) {
  async function pauseEnabledAssignmentsForEmployment(input: {
    action?: "editPeriod";
    employmentId: number;
    selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    auditContext?: AdminAuditContext;
    eventTime?: Date;
  }) {
    const changes = await pauseSelectedAssignments(input.selectedAssignments, input.employmentId);
    return await recordCascade(
      deps.auditLogWriter,
      changes,
      ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS.pause,
      { kind: "employment", action: input.action ?? "pause", employmentId: input.employmentId },
      input.auditContext,
      input.eventTime,
    );
  }

  async function pauseSelectedAssignments(
    assignments: readonly OrganizationResponsibilityAssignmentWriteTarget[],
    employmentId: number,
  ) {
    const changes: OrganizationResponsibilityAssignmentLifecycleChange[] = [];
    for (const assignment of assignments) {
      if (assignment.employmentId !== employmentId)
        throw new Error("Locked Assignment does not belong to the selected Employment");
      if (assignment.status !== OrganizationResponsibilityAssignmentStatus.Enable) continue;
      changes.push(
        await deps.assignmentStore.updateLockedAssignmentLifecycle({
          assignment,
          status: OrganizationResponsibilityAssignmentStatus.Pause,
          endTime: assignment.endTime,
        }),
      );
    }
    return changes;
  }

  return {
    ...createEmploymentAssignmentEndParticipant(deps),
    pauseEnabledAssignmentsForEmployment,
  };
}

export function createOrganizationResponsibilityParentLifecycleParticipant(
  deps: CreateOrganizationResponsibilityParentLifecycleParticipantDeps,
) {
  const organizationGuard = createOrganizationResponsibilityParentLifecycleGuard(deps.assignmentStore);
  async function endOpenAssignmentsForUserResignation(input: {
    userId: number;
    selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    endTime: Date;
    auditContext?: AdminAuditContext;
  }) {
    const changes = await endLockedResponsibilityAssignments(deps.assignmentStore, input);
    return await recordCascade(
      deps.auditLogWriter,
      changes,
      ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS.end,
      { kind: "user", action: "resignation", userId: input.userId },
      input.auditContext,
      input.endTime,
    );
  }

  return {
    ...createEmploymentAssignmentLifecycleParticipant(deps),
    lockAssignmentsForEmployments: deps.assignmentStore.lockAssignmentsForEmployments,
    assertNoOpenAssignmentsTargetingOrganizationSubtree:
      organizationGuard.assertNoOpenAssignmentsTargetingOrganizationSubtree,
    endOpenAssignmentsForUserResignation,
  };
}

export type OrganizationResponsibilityParentLifecycleParticipant = ReturnType<
  typeof createOrganizationResponsibilityParentLifecycleParticipant
>;
