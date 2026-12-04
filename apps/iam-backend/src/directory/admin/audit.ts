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
