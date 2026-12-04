import type { DbClient } from "@backend/platform/db";
import { firstRow, ilikeContainsIf } from "@backend/platform/db/query-utils";
import { auditLogs } from "@backend/platform/db/schema/public";
import type { AuditLogWrite } from "@iam/contracts-directory/audit";
import type { Json } from "drizzle-orm";
import { and, count, desc, eq, gte, inArray, lte, or } from "drizzle-orm";
import type { AuditLogPaginationQueryDto } from "./audit.type";

export function createAuditRepository(db: DbClient) {
  return {
    async createAuditLog(input: AuditLogWrite) {
      const values: typeof auditLogs.$inferInsert = {
        action: input.action,
        outcome: input.outcome,
        actorType: input.actorType,
        actorUserId: input.actorUserId,
        actorUsername: input.actorUsername,
        actorClientCode: input.actorClientCode,
        actorSystemKey: input.actorSystemKey,
        targetType: input.targetType,
        targetId: input.targetId,
        targetCode: input.targetCode,
        sourceApp: input.sourceApp,
        requestId: input.requestId,
        traceId: input.traceId,
        ip: input.ip,
        userAgent: input.userAgent,
        route: input.route,
        method: input.method,
        details: (input.details ?? {}) as Json,
      };
      if (input.eventTime !== undefined) {
        values.eventTime = input.eventTime;
      }
      await db.insert(auditLogs).values(values);
    },
    async searchAuditLogsPaged(query: AuditLogPaginationQueryDto) {
      const where = auditLogWhere(query);
      const [rows, totalRows] = await Promise.all([
        db
          .select()
          .from(auditLogs)
          .where(where)
          .orderBy(desc(auditLogs.eventTime), desc(auditLogs.id))
          .limit(query.pageSize)
          .offset((query.pageNum - 1) * query.pageSize),
        db.select({ value: count() }).from(auditLogs).where(where),
      ]);
      return { rows, total: firstRow(totalRows)?.value ?? 0 };
    },
  };
}

export type AuditRepository = ReturnType<typeof createAuditRepository>;

function auditLogWhere(query: AuditLogPaginationQueryDto) {
  const conditions = query.conditions;
  const targetIdKeyword =
    conditions.targetKeyword !== undefined && /^\d+$/.test(conditions.targetKeyword)
      ? Number(conditions.targetKeyword)
      : undefined;
  // target_id is a PostgreSQL integer; larger numeric keywords can still be business codes.
  const matchingTargetId =
    targetIdKeyword !== undefined && targetIdKeyword > 0 && targetIdKeyword <= 2_147_483_647
      ? eq(auditLogs.targetId, targetIdKeyword)
      : undefined;
  return and(
    conditions.action === undefined ? undefined : eq(auditLogs.action, conditions.action),
    conditions.actions === undefined ? undefined : inArray(auditLogs.action, conditions.actions),
    conditions.outcome === undefined ? undefined : eq(auditLogs.outcome, conditions.outcome),
    conditions.actorType === undefined ? undefined : eq(auditLogs.actorType, conditions.actorType),
    conditions.actorUserId === undefined ? undefined : eq(auditLogs.actorUserId, conditions.actorUserId),
    conditions.actorUsername === undefined ? undefined : eq(auditLogs.actorUsername, conditions.actorUsername),
    conditions.actorClientCode === undefined ? undefined : eq(auditLogs.actorClientCode, conditions.actorClientCode),
    conditions.actorSystemKey === undefined ? undefined : eq(auditLogs.actorSystemKey, conditions.actorSystemKey),
    conditions.actorKeyword === undefined
      ? undefined
      : or(
          ilikeContainsIf(auditLogs.actorUsername, conditions.actorKeyword),
          ilikeContainsIf(auditLogs.actorClientCode, conditions.actorKeyword),
          ilikeContainsIf(auditLogs.actorSystemKey, conditions.actorKeyword),
        ),
    conditions.targetType === undefined ? undefined : eq(auditLogs.targetType, conditions.targetType),
    conditions.targetId === undefined ? undefined : eq(auditLogs.targetId, conditions.targetId),
    conditions.targetCode === undefined ? undefined : eq(auditLogs.targetCode, conditions.targetCode),
    conditions.targetKeyword === undefined
      ? undefined
      : or(ilikeContainsIf(auditLogs.targetCode, conditions.targetKeyword), matchingTargetId),
    conditions.requestId === undefined ? undefined : eq(auditLogs.requestId, conditions.requestId),
    conditions.traceId === undefined ? undefined : eq(auditLogs.traceId, conditions.traceId),
    conditions.eventTimeFrom === undefined ? undefined : gte(auditLogs.eventTime, conditions.eventTimeFrom),
    conditions.eventTimeTo === undefined ? undefined : lte(auditLogs.eventTime, conditions.eventTimeTo),
  );
}
