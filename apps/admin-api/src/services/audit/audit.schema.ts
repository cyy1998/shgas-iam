import { createPageQuerySchema } from "@admin-api/lib/pagination/schema";
import { z } from "@hono/zod-openapi";
import { AuditActionSchema, AuditTargetTypeSchema } from "@iam/contracts-directory/audit";
import { AuditActorTypeSchema, AuditLogDtoSchema, AuditOutcomeSchema } from "./audit-log.schema";

export const AuditLogQueryConditionsSchema = z
  .object({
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
  })
  .openapi("AuditLogQueryConditions");

export const AuditLogPaginationQueryDtoSchema =
  createPageQuerySchema(AuditLogQueryConditionsSchema).openapi("AuditLogPaginationQueryDto");

export { AuditLogDtoSchema };
