import type { AuditDetails, AuditLogInput, AuditLogWrite } from "@iam/contracts-directory/audit";
import { AuditLogWriteSchema, normalizeAuditActor, redactAuditDetails } from "@iam/contracts-directory/audit";

function enrichAuditDetails(input: AuditLogInput, selfTargetActorType: "user" | "admin"): AuditDetails {
  const details = { ...(input.details ?? {}) };
  const actorName =
    input.actorName ??
    (input.actorType === selfTargetActorType &&
    input.targetType === "user" &&
    input.actorUserId !== undefined &&
    input.actorUserId !== null &&
    input.actorUserId === input.targetId
      ? input.targetName
      : null);
  if (actorName) {
    details.actorName = actorName;
  }
  if (input.targetName) {
    details.targetName = input.targetName;
  }
  return details;
}

export interface CreateAuditLogWriterDeps {
  auditRepository: { createAuditLog: (input: AuditLogWrite) => Promise<void> };
  sourceApp: string;
  selfTargetActorType?: "user" | "admin";
}

export function createAuditLogWriter(deps: CreateAuditLogWriterDeps) {
  async function recordAuditLog(input: AuditLogInput) {
    const actor = normalizeAuditActor({
      actorType: input.actorType,
      actorUserId: input.actorUserId ?? null,
      actorUsername: input.actorUsername ?? null,
      actorClientCode: input.actorClientCode ?? null,
      actorSystemKey: input.actorSystemKey ?? null,
    });
    const auditLog = AuditLogWriteSchema.parse({
      ...input,
      ...actor,
      sourceApp: input.sourceApp ?? deps.sourceApp,
      targetId: input.targetId ?? null,
      targetCode: input.targetCode ?? null,
      requestId: input.requestId ?? null,
      traceId: input.traceId ?? null,
      ip: input.ip ?? null,
      userAgent: input.userAgent ?? null,
      route: input.route ?? null,
      method: input.method ?? null,
      details: redactAuditDetails(enrichAuditDetails(input, deps.selfTargetActorType ?? "user")),
    });
    await deps.auditRepository.createAuditLog(auditLog);
  }

  return { recordAuditLog };
}

export type AuditLogWriter = ReturnType<typeof createAuditLogWriter>;

export type AdminAuditContext = Pick<AuditLogInput, "actorType"> &
  Partial<AuditLogInput> & {
    principalSessionId?: string | null;
  };

export function createAdminAuditWriter(auditRepository: CreateAuditLogWriterDeps["auditRepository"]) {
  return createAuditLogWriter({ auditRepository, sourceApp: "iam-admin", selfTargetActorType: "admin" });
}

type AdminAuditTarget = {
  type: string;
  id?: number | null;
  code?: string | null;
  name?: string | null;
};

const ADMIN_SYSTEM_AUDIT_ACTOR = { actorType: "system", actorSystemKey: "admin-api" } as const;

export function buildAdminResourceAudit(
  action: string,
  target: AdminAuditTarget,
  details: AuditLogInput["details"],
  auditContext?: AdminAuditContext,
  eventTime?: Date,
): AuditLogInput {
  return {
    ...(auditContext ?? ADMIN_SYSTEM_AUDIT_ACTOR),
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
