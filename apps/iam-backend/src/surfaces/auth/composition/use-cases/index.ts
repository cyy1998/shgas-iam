import type { AuditLogWriter } from "@backend/platform/db/audit";
import { mapUnitOfWork } from "@backend/platform/unit-of-work";
import { createRequestPasswordResetCodeUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/request-password-reset-code/request-password-reset-code.use-case";
import { createResetPasswordUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/reset-password/reset-password.use-case";
import type { LoggerPort } from "../runtime/types";
import type { ApiServices } from "../services";
import type { createAuthApiUnitOfWork } from "../tx";

type ApiUnitOfWork = ReturnType<typeof createAuthApiUnitOfWork>;

export interface CreateApiUseCasesOptions {
  auditLogWriter: AuditLogWriter;
  services: ApiServices;
  logger: LoggerPort;
  unitOfWork: ApiUnitOfWork;
}

export function createApiUseCases(options: CreateApiUseCasesOptions) {
  const { auditLogWriter, logger, services, unitOfWork } = options;

  const accountRecovery = {
    requestPasswordResetCode: createRequestPasswordResetCodeUseCase({
      auditLogWriter,
      boundMobileResolver: services.accountRecovery,
      smsChallenge: services.smsChallenge,
    }),
    resetPassword: createResetPasswordUseCase({
      auditLogWriter,
      boundMobileResolver: services.accountRecovery,
      passwordHasher: services.userPassword,
      recoveryRateLimit: services.recoveryRateLimit,
      sessionRevocation: services.recoverySessionRevocation,
      logger,
      smsChallenge: services.smsChallenge,
      uow: mapUnitOfWork(unitOfWork, (tx) => ({
        auditLogWriter: tx.auditLogWriter,
        userWriter: tx.repositories.user,
      })),
    }),
  };

  return {
    accountRecovery,
  };
}

export type ApiUseCases = ReturnType<typeof createApiUseCases>;
