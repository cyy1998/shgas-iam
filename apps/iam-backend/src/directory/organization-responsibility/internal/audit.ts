import type { AdminAuditContext } from "@backend/directory/admin/audit";
import { buildAdminResourceAudit } from "@backend/directory/admin/audit";
import type { ResponsibilityAssignmentCascadeCause } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import type { OrganizationResponsibilityAssignmentRecordCreate } from "@backend/directory/domain/organization-responsibility";
import type {
  OrganizationResponsibilityAssignmentStatus,
  OrganizationResponsibilityTypeCode,
} from "@iam/contracts-core";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS } from "@iam/contracts-directory";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

export function buildOrganizationResponsibilityAssignmentCreateAudit(
  assignment: OrganizationResponsibilityAssignmentRecordCreate & { id: number },
  auditContext?: AdminAuditContext,
): AuditLogInput {
  return buildAdminResourceAudit(
    ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS.create,
    {
      type: "organization_responsibility_assignment",
      id: assignment.id,
    },
    {
      binding: {
        employmentId: assignment.employmentId,
        targetOrganizationId: assignment.targetOrganizationId,
        typeCode: assignment.typeCode,
      },
      changed: true,
      before: null,
      after: {
        status: assignment.status,
        startTime: assignment.startTime,
        endTime: assignment.endTime,
      },
      cause: "direct",
    },
    auditContext,
  );
}

type OrganizationResponsibilityLifecycleAuditAction =
  (typeof ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS)[Exclude<
    keyof typeof ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS,
    "create"
  >];

interface OrganizationResponsibilityLifecycleAuditState {
  status: OrganizationResponsibilityAssignmentStatus;
  startTime: Date;
  endTime: Date | null;
}

export function buildOrganizationResponsibilityAssignmentLifecycleAudit(input: {
  action: OrganizationResponsibilityLifecycleAuditAction;
  assignment: {
    id: number;
    employmentId: number;
    targetOrganizationId: number;
    typeCode: OrganizationResponsibilityTypeCode;
  };
  before: OrganizationResponsibilityLifecycleAuditState;
  after: OrganizationResponsibilityLifecycleAuditState;
  cause?: "direct" | ResponsibilityAssignmentCascadeCause;
  changed?: boolean;
  auditContext?: AdminAuditContext;
}): AuditLogInput {
  return buildAdminResourceAudit(
    input.action,
    {
      type: "organization_responsibility_assignment",
      id: input.assignment.id,
    },
    {
      binding: {
        employmentId: input.assignment.employmentId,
        targetOrganizationId: input.assignment.targetOrganizationId,
        typeCode: input.assignment.typeCode,
      },
      changed: input.changed ?? true,
      before: input.before,
      after: input.after,
      cause: input.cause ?? "direct",
    },
    input.auditContext,
  );
}
