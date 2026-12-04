import type { AuditActorType, AuditDetails, AuditOutcome, AuditRequestContext } from "@iam/contracts-directory/audit";

export interface CustomSsoLoggerPort {
  info: (fields: Record<string, unknown>, message: string) => void;
  warn: (fields: Record<string, unknown>, message: string) => void;
}

export type CustomSsoAuditInput = Partial<AuditRequestContext> & {
  action: string;
  outcome: AuditOutcome;
  actorType: AuditActorType;
  actorUserId?: number | null;
  actorSystemKey?: string | null;
  targetType: string;
  targetId?: number | null;
  targetCode?: string | null;
  details?: AuditDetails;
};

export interface CustomSsoAuditPort {
  recordAuditLog: (input: CustomSsoAuditInput) => Promise<void>;
}
