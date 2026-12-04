import type { BoundRecoveryAccount } from "@auth-api/services/account-recovery/account-recovery.type";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

export interface RequestPasswordResetCodeUseCaseDeps {
  auditLogWriter: { recordAuditLog: (input: AuditLogInput) => Promise<void> };
  boundMobileResolver: { resolveBoundAccount: (username: string) => Promise<BoundRecoveryAccount | null> };
  smsChallenge: {
    issue: (scope: {
      purpose: "password_reset";
      userId: number;
      phone: string;
    }) => Promise<{ retryAfterSeconds: number }>;
  };
}
