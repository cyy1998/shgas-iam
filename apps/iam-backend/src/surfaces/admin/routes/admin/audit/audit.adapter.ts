import type { AdminAuditService } from "@backend/directory/admin/audit";
import { AuditLogPaginationQueryDtoSchema } from "@backend/directory/admin/audit";
import { defineAdminApiQueryOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";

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
