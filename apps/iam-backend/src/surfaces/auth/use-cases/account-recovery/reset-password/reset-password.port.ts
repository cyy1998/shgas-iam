import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import type { LoggerPort } from "@backend/surfaces/auth/composition/runtime/types";
import type { BoundRecoveryAccount } from "@backend/surfaces/auth/services/account-recovery/account-recovery.type";
import type { SmsChallengeConsumeResult } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.type";
import type { AuditLogInput } from "@iam/contracts-directory/audit";

interface ResetPasswordAuditWriterPort {
  recordAuditLog: (input: AuditLogInput) => Promise<void>;
}

interface ResetPasswordTransactionPorts {
  auditLogWriter: ResetPasswordAuditWriterPort;
  userWriter: {
    resetPasswordForBoundMobile: (userId: number, mobile: string, passwordHash: string) => Promise<boolean>;
  };
}

type RevocationBatch = {
  userSessionsTerminated: number;
  clientSessionsTerminated: number;
  results: readonly { status: string }[];
  unfinished: readonly unknown[];
};

export interface ResetPasswordUseCaseDeps {
  auditLogWriter: ResetPasswordAuditWriterPort;
  boundMobileResolver: {
    resolveBoundAccount: (username: string, phoneNumber?: string) => Promise<BoundRecoveryAccount | null>;
  };
  logger: Pick<LoggerPort, "error" | "warn">;
  sessionRevocation: {
    revokeForPasswordReset: (
      subjectIdentifier: string,
    ) => Promise<
      { status: "completed"; batch: RevocationBatch } | { status: "capture_failed" | "execution_unconfirmed" }
    >;
  };
  recoveryRateLimit: { reserveSubmission: (username: string) => Promise<() => Promise<void>> };
  passwordHasher: {
    assertStrongPassword: (password: string) => void;
    hashUserPassword: (password: string) => Promise<string>;
  };
  smsChallenge: {
    consume: (
      scope: { purpose: "password_reset"; userId: number; phone: string },
      code: string,
    ) => Promise<SmsChallengeConsumeResult>;
  };
  uow: UnitOfWorkPort<ResetPasswordTransactionPorts>;
}
