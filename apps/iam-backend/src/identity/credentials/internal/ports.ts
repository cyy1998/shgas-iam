import type { AuditLogInput, AuditRequestContext } from "@iam/contracts-directory/audit";

export interface CredentialRequestOptions {
  requestContext?: AuditRequestContext;
}

export interface CredentialAuditWriter {
  recordAuditLog: (input: AuditLogInput) => Promise<void>;
}

export interface RecoveryRateLimit {
  take(
    kind: "send" | "reset",
    value: string,
    windowMs: number,
    limit: number,
  ): Promise<{ retryAfterMs: number } | { release(): Promise<void> }>;
}

export type AcquireSubjectBudget = (userId: number, limit: number, windowSeconds: number) => Promise<number>;
