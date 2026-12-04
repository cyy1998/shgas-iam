import type { EndedEmployment } from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { buildAdminResourceAudit } from "../admin-resource-audit";

export { buildEmploymentAudit } from "@backend/directory/employment/internal/audit";

export function buildEmploymentResignUserAudit(
  user: { id: number; username: string; name?: string | null },
  auditContext: AdminAuditContext | undefined,
  changed: boolean,
  endedEmployments: readonly EndedEmployment[],
  eventTime?: Date,
): AuditLogInput {
  return buildAdminResourceAudit(
    "admin.employment.resign_user",
    {
      type: "user",
      id: user.id,
      code: user.username,
    },
    {
      username: user.username,
      resigned: true,
      changed,
      endedEmployments,
    },
    auditContext,
    eventTime,
  );
}
