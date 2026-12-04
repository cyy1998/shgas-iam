import { defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { AuditLogPaginationQueryDtoSchema } from "@admin-api/services/audit/audit.schema";
import type { AdminAuditService } from "@admin-api/services/audit/audit.service";
import type { AdminRouteHandler } from "@admin-api/types/lib";
import type { z } from "zod";
import type * as routes from "./audit.routes";

export interface CreateAuditAdapterDeps {
  auditService: Pick<AdminAuditService, "searchAuditLogsForAdmin">;
}

export function createAuditAdapter(deps: CreateAuditAdapterDeps) {
  const searchAuditLogs = defineAdminApiQueryOperation({
    operationId: "admin.audit.search",
    input: AuditLogPaginationQueryDtoSchema,
    restInput: (c) => c.req.valid("json") as z.infer<typeof AuditLogPaginationQueryDtoSchema>,
    handler: (input) => deps.auditService.searchAuditLogsForAdmin(input),
  });

  const auditAdminRouter = router({
    search: searchAuditLogs.toTRPC(),
  });

  return {
    auditAdminRouter,
    auditLogsSearch: searchAuditLogs.toHandler<AdminRouteHandler<typeof routes.auditLogsSearch>>(),
  };
}

export type AuditAdapter = ReturnType<typeof createAuditAdapter>;
