import { createAdminAuditWriter } from "@backend/directory/admin/audit";
import type { AuditRepository } from "./audit.repository";
import type { AuditLogPaginationQueryDto } from "./audit.type";
import { AuditLogDtoSchema } from "./audit-log.schema";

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
    return {
      result: rows.map((row) => AuditLogDtoSchema.parse(row)),
      total,
      pageNum: query.pageNum,
      pageSize: query.pageSize,
      pages: total === 0 ? 0 : Math.ceil(total / query.pageSize),
    };
  }

  return {
    recordAuditLog,
    searchAuditLogsForAdmin,
  };
}

export type AdminAuditService = ReturnType<typeof createAdminAuditService>;
export type AuditLogWriterPort = Pick<AdminAuditService, "recordAuditLog">;
