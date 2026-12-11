import type { AdminAuditContext } from "@backend/directory/admin/audit";
import { buildAdminResourceAudit } from "@backend/directory/admin/audit";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import type { AdminClientRecord } from "./admin-types";

export function clientAuditTarget(client: Pick<AdminClientRecord, "id" | "clientCode" | "clientName">) {
  return { type: "client", id: client.id, code: client.clientCode, name: client.clientName } as const;
}

export function buildAdminClientAudit(
  action: string,
  clientDto: Pick<AdminClientRecord, "id" | "clientCode" | "clientName" | "status">,
  details: Record<string, unknown>,
  auditContext?: AdminAuditContext,
): AuditLogInput {
  return buildAdminResourceAudit(
    action,
    clientAuditTarget(clientDto),
    {
      clientCode: clientDto.clientCode,
      clientName: clientDto.clientName,
      status: clientDto.status,
      ...details,
    },
    auditContext,
  );
}
