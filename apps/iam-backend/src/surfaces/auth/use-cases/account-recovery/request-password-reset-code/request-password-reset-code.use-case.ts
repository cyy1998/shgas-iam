import { withApiRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";
import { buildSmsCodeSendAudit } from "@backend/surfaces/auth/services/audit/events/auth.audit";
import type { RequestPasswordResetCodeUseCaseDeps } from "./request-password-reset-code.port";
import type {
  RequestPasswordResetCodeInput,
  RequestPasswordResetCodeOptions,
} from "./request-password-reset-code.type";

export function createRequestPasswordResetCodeUseCase(deps: RequestPasswordResetCodeUseCaseDeps) {
  async function execute(
    input: RequestPasswordResetCodeInput,
    options: RequestPasswordResetCodeOptions = {},
  ): Promise<void> {
    const account = await deps.boundMobileResolver.resolveBoundAccount(input.username);
    if (!account) return;
    const phoneNumber = account.mobile;
    await deps.smsChallenge.issue({ purpose: "password_reset", userId: account.id, phone: phoneNumber });
    await deps.auditLogWriter.recordAuditLog(
      withApiRequestContext(
        options.requestContext,
        buildSmsCodeSendAudit({
          phoneNumber,
          usage: "password_reset",
          username: input.username,
        }),
      ),
    );
  }

  return { execute };
}

export type RequestPasswordResetCodeUseCase = ReturnType<typeof createRequestPasswordResetCodeUseCase>;
