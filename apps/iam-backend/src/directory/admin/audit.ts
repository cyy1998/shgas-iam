import { selectAuditLogSchema } from "@backend/platform/db/schema/public";
import {
  AuditActionSchema,
  AuditActorTypeSchema,
  AuditDetailsSchema,
  AuditOutcomeSchema,
  AuditTargetTypeSchema,
} from "@iam/contracts-directory/audit";
import { z } from "zod";
import type { AuditRepository } from "./internal/audit-postgres";
import { createPageQuerySchema } from "./pagination";

export { createAuditRepository } from "./internal/audit-postgres";

import { type CreateAuditLogWriterDeps, createAuditLogWriter } from "@backend/platform/db/audit";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { UnitOfWorkTransactionOptions } from "@backend/platform/unit-of-work";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

export type AdminAuditContext = Pick<AuditLogInput, "actorType"> &
  Partial<AuditLogInput> & {
    principalSessionId?: string | null;
  };

export function adminAuditTransactionOptions(auditContext?: AdminAuditContext): UnitOfWorkTransactionOptions {
  return {
    observability: pickObservabilityContext(auditContext),
  };
}

type AdminAuditTarget = {
  type: string;
  id?: number | null;
  code?: string | null;
  name?: string | null;
};

function resolveAuditContext(auditContext?: AdminAuditContext): AdminAuditContext {
  return (
    auditContext ?? {
      actorType: "system",
      actorSystemKey: "admin-api",
    }
  );
}

export function buildAdminResourceAudit(
  action: string,
  target: AdminAuditTarget,
  details: AuditLogInput["details"],
  auditContext?: AdminAuditContext,
  eventTime?: Date,
): AuditLogInput {
  return {
    ...resolveAuditContext(auditContext),
    ...(eventTime !== undefined && { eventTime }),
    action,
    outcome: "success",
    targetType: target.type,
    targetId: target.id ?? null,
    targetCode: target.code ?? null,
    targetName: target.name ?? null,
    details,
  };
}

export function createAdminAuditWriter(auditRepository: CreateAuditLogWriterDeps["auditRepository"]) {
  return createAuditLogWriter({ auditRepository, sourceApp: "iam-admin", selfTargetActorType: "admin" });
}

export const AuditLogDtoSchema = z.object(selectAuditLogSchema.shape).extend({
  action: AuditActionSchema,
  outcome: AuditOutcomeSchema.clone(),
  actorType: AuditActorTypeSchema.clone(),
  targetType: AuditTargetTypeSchema,
  details: AuditDetailsSchema,
});

export const AuditLogQueryConditionsSchema = z.object({
  action: AuditActionSchema.optional(),
  actions: z.array(AuditActionSchema).min(1).max(50).optional(),
  outcome: AuditOutcomeSchema.optional(),
  actorType: AuditActorTypeSchema.optional(),
  actorUserId: z.number().int().positive().optional(),
  actorUsername: z.string().min(1).max(64).optional(),
  actorClientCode: z.string().min(1).max(64).optional(),
  actorSystemKey: z.string().min(1).max(128).optional(),
  actorKeyword: z.string().min(1).max(128).optional(),
  targetType: AuditTargetTypeSchema.optional(),
  targetId: z.number().int().positive().optional(),
  targetCode: z.string().min(1).max(128).optional(),
  targetKeyword: z.string().min(1).max(128).optional(),
  requestId: z.string().min(1).max(128).optional(),
  traceId: z.string().min(1).max(128).optional(),
  eventTimeFrom: z.coerce.date().optional(),
  eventTimeTo: z.coerce.date().optional(),
});

export const AuditLogPaginationQueryDtoSchema = createPageQuerySchema(AuditLogQueryConditionsSchema);

export type AuditLogPaginationQueryDto = z.infer<typeof AuditLogPaginationQueryDtoSchema>;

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
