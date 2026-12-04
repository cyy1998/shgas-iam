import { selectAuditLogSchema } from "@backend/platform/db/schema/public";
import {
  AuditActorSchema as ActorSchema,
  AuditActorTypeSchema as ActorTypeSchema,
  AuditActionSchema,
  AuditDetailsSchema,
  AuditLogWriteSchema,
  AuditTargetTypeSchema,
  AuditOutcomeSchema as OutcomeSchema,
  AuditRequestContextSchema as RequestContextSchema,
  AuditTargetSchema as TargetSchema,
} from "@iam/contracts-directory/audit";
import { z } from "zod";

export { AuditActionSchema, AuditDetailsSchema, AuditTargetTypeSchema };
// Contracts may be loaded before the OpenAPI extension initializes Zod.
export const AuditActorTypeSchema = ActorTypeSchema.clone();
export const AuditOutcomeSchema = OutcomeSchema.clone();
export const AuditActorSchema = ActorSchema.clone();
export const AuditTargetSchema = TargetSchema.clone();
export const AuditRequestContextSchema = RequestContextSchema.clone();
export const AuditLogWriteDtoSchema = AuditLogWriteSchema.clone();

export const AuditLogDtoSchema = z.object(selectAuditLogSchema.shape).extend({
  action: AuditActionSchema,
  outcome: AuditOutcomeSchema,
  actorType: AuditActorTypeSchema,
  targetType: AuditTargetTypeSchema,
  details: AuditDetailsSchema,
});
