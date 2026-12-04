import type { AdminAuditContext } from "@backend/directory/admin/audit";
import { buildAdminResourceAudit } from "@backend/directory/admin/audit";
import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

export function buildAdminClientAudit(
  action: string,
  clientDto: GenericClientRuntimeDto,
  details: Record<string, unknown>,
  auditContext?: AdminAuditContext,
): AuditLogInput {
  return buildAdminResourceAudit(
    action,
    {
      type: "client",
      id: clientDto.id,
      code: clientDto.clientCode,
      name: clientDto.clientName,
    },
    {
      clientCode: clientDto.clientCode,
      clientName: clientDto.clientName,
      status: clientDto.status,
      ...details,
    },
    auditContext,
  );
}
