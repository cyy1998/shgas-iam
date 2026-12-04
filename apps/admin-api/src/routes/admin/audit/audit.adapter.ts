import { defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { AuditLogPaginationQueryDtoSchema } from "@admin-api/services/audit/audit.schema";
import type { AdminAuditService } from "@admin-api/services/audit/audit.service";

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
