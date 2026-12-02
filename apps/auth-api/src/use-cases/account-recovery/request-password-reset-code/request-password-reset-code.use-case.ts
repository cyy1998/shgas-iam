import { VerificationCodeUsage } from "@auth-api/enums/verificationCode.usage";
import { withApiRequestContext } from "@auth-api/services/audit/audit.context";
import { buildSmsCodeSendAudit } from "@auth-api/services/audit/events/auth.audit";
import { BadRequestError } from "@iam/runtime/errors";
import type { RequestPasswordResetCodeUseCaseDeps } from "./request-password-reset-code.port";
import type {
  RequestPasswordResetCodeInput,
  RequestPasswordResetCodeOptions,
} from "./request-password-reset-code.type";

export function createRequestPasswordResetCodeUseCase(deps: RequestPasswordResetCodeUseCaseDeps) {
  async function execute(
    input: RequestPasswordResetCodeInput,
    options: RequestPasswordResetCodeOptions = {},
  ): Promise<boolean> {
    if (!input.username || [...input.username].length > 64) throw new BadRequestError("用户名无效");
    const account = await deps.boundMobileResolver.resolveBoundAccount(input.username);
    if (!account) throw new BadRequestError("无法获取绑定手机号");
    const phoneNumber = account.mobile;
    await deps.smsChallenge.issue({ purpose: "password_reset", userId: account.id, phone: phoneNumber });
    await deps.auditLogWriter.recordAuditLog(
      withApiRequestContext(
        options.requestContext,
        buildSmsCodeSendAudit({
          phoneNumber,
          usage: VerificationCodeUsage.ResetPassword,
          username: input.username,
        }),
      ),
    );
    return true;
  }

  return { execute };
}

export type RequestPasswordResetCodeUseCase = ReturnType<typeof createRequestPasswordResetCodeUseCase>;
