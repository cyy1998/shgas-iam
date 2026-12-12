import { type AdminAuditContext, buildAdminResourceAudit } from "@backend/platform/runtime/audit";
import type { EmploymentStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

type EmploymentAuditTarget = {
  id: number;
  userId?: number;
  posId?: number;
  orgId?: number;
  isPrimary?: boolean;
  status?: EmploymentStatus;
  user?: { name?: string | null; username: string };
  organization?: { assignedOrg?: { orgCode: string; orgName?: string | null } };
  position?: { posCode: string; posName?: string | null };
};

export function buildEmploymentAudit(
  action: string,
  target: EmploymentAuditTarget,
  details: Record<string, unknown>,
  auditContext?: AdminAuditContext,
  eventTime?: Date,
): AuditLogInput {
  return buildAdminResourceAudit(
    action,
    {
      type: "employment",
      id: target.id,
      name: target.user?.name ?? target.position?.posName ?? null,
    },
    {
      userId: target.userId,
      userName: target.user?.name,
      username: target.user?.username,
      posId: target.posId,
      posCode: target.position?.posCode,
      posName: target.position?.posName,
      orgId: target.orgId,
      orgCode: target.organization?.assignedOrg?.orgCode,
      orgName: target.organization?.assignedOrg?.orgName,
      isPrimary: target.isPrimary,
      status: target.status,
      ...details,
    },
    auditContext,
    eventTime,
  );
}
