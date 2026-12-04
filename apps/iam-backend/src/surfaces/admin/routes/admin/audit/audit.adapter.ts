import { defineAdminApiQueryOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { AuditLogPaginationQueryDtoSchema } from "@backend/surfaces/admin/services/audit/audit.schema";
import type { AdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";

export interface CreateAuditAdapterDeps {
  auditService: Pick<AdminAuditService, "searchAuditLogsForAdmin">;
}

export function createAuditAdapter(deps: CreateAuditAdapterDeps) {
  const searchAuditLogs = defineAdminApiQueryOperation({
    operationId: "admin.audit.search",
    input: AuditLogPaginationQueryDtoSchema,

    handler: (input) => deps.auditService.searchAuditLogsForAdmin(input),
  });

  const auditAdminRouter = router({
    search: searchAuditLogs.toTRPC(),
  });

  return {
    auditAdminRouter,
  };
}

export type AuditAdapter = ReturnType<typeof createAuditAdapter>;
