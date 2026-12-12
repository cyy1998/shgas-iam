import { createAdminAuditWriter } from "@backend/platform/runtime/audit";
import { createPageResult } from "@backend/platform/runtime/pagination";
import { AuditLogDtoSchema, type AuditLogPaginationQueryDto } from "./audit-schema";
import type { AuditRepository } from "./internal/audit-postgres";

export { AuditLogPaginationQueryDtoSchema } from "./audit-schema";
export { createAuditRepository } from "./internal/audit-postgres";

function normalizeAuditLogQueryActions(query: AuditLogPaginationQueryDto): AuditLogPaginationQueryDto {
  const { action, actions, ...conditions } = query.conditions;
  const requestedActions = [action, ...(actions ?? [])].filter((value): value is string => value !== undefined);

  if (requestedActions.length === 0) {
    return query;
  }

  return {
    ...query,
    conditions: {
      ...conditions,
      actions: [...new Set(requestedActions)],
    },
  };
}

export interface CreateAdminAuditServiceDeps {
  auditRepository: AuditRepository;
}

export function createAdminAuditService(deps: CreateAdminAuditServiceDeps) {
  const { recordAuditLog } = createAdminAuditWriter(deps.auditRepository);

  async function searchAuditLogsForAdmin(query: AuditLogPaginationQueryDto) {
    const { rows, total } = await deps.auditRepository.searchAuditLogsPaged(normalizeAuditLogQueryActions(query));
    return createPageResult({ ...query, result: rows.map((row) => AuditLogDtoSchema.parse(row)), total });
  }

  return {
    recordAuditLog,
    searchAuditLogsForAdmin,
  };
}

export type AdminAuditService = ReturnType<typeof createAdminAuditService>;
