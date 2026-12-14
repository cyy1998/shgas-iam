import {
  AuditActionSchema,
  AuditActorTypeSchema,
  AuditDetailsSchema,
  AuditOutcomeSchema,
  AuditTargetTypeSchema,
} from "@iam/contracts-directory/audit";
import { z } from "zod";
import { createPageQuerySchema } from "./pagination";

const auditId = z.int().min(-2_147_483_648).max(2_147_483_647);

export const AuditLogDtoSchema = z.object({
  id: auditId,
  eventTime: z.date(),
  actorUserId: auditId.nullable(),
  actorUsername: z.string().max(64).nullable(),
  actorClientCode: z.string().max(64).nullable(),
  actorSystemKey: z.string().max(128).nullable(),
  targetId: auditId.nullable(),
  targetCode: z.string().max(128).nullable(),
  sourceApp: z.string().max(32),
  requestId: z.string().max(128).nullable(),
  traceId: z.string().max(128).nullable(),
  ip: z.string().max(64).nullable(),
  userAgent: z.string().max(512).nullable(),
  route: z.string().max(255).nullable(),
  method: z.string().max(16).nullable(),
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
