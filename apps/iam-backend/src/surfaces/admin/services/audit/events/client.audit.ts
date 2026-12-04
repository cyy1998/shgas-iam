import type { GenericClientRuntimeDto } from "@backend/directory/domain/client";
import type { AdminAuditContext, AuditLogInput } from "@backend/surfaces/admin/services/audit/audit.context";
import { buildAdminResourceAudit } from "../admin-resource-audit";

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
