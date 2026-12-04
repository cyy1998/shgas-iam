import { InvalidMobileError } from "@backend/directory/domain/user";
import type { AuditLogWriterPort } from "@backend/platform/http/audit-request-context";
import { withAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { CustomError } from "@backend/platform/runtime/errors";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { LoggerPort } from "@backend/surfaces/auth/composition/runtime/types";
import { HumanVerificationAction } from "@backend/surfaces/auth/enums/humanVerification.action";
import { exposeImageCaptchaTicket } from "@backend/surfaces/auth/middlewares/image-captcha-response";
import { getApiAuditRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";
import { buildSmsCodeSendAudit } from "@backend/surfaces/auth/services/audit/events/auth.audit";
import type { CapService } from "@backend/surfaces/auth/services/human-verification/cap.service";
import { InvalidHumanVerificationSiteError } from "@backend/surfaces/auth/services/human-verification/human-verification.error";
import type { HumanRiskServicePort } from "@backend/surfaces/auth/services/human-verification/human-verification.port";
import { createHumanVerificationContext } from "@backend/surfaces/auth/services/human-verification/human-verification.type";
import { isValidMobileNumber } from "@backend/surfaces/auth/services/mobile/mobile-number";
import type { SmsChallengeService } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.service";
import type { RequestPasswordResetCodeUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/request-password-reset-code/request-password-reset-code.use-case";
import type { ResetPasswordUseCase } from "@backend/surfaces/auth/use-cases/account-recovery/reset-password/reset-password.use-case";
import { IMAGE_CAPTCHA_PROOF_HEADER } from "@iam/contracts-auth";
import { type PublicClientStatusDto, PublicClientStatusDtoSchema } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { INTERNAL_SERVER_ERROR, OK } from "@iam/contracts-core/http";
import { maskMobile } from "./open.presenter";
import type { OpenRouteHandler } from "./open.type";
import { requirePhoneNumber, requireRecoveryUsername } from "./open.validation";

export interface CreateOpenHandlersDeps {
  wechatQrEnabled: boolean;
  accountRecovery: {
    requestPasswordResetCode: RequestPasswordResetCodeUseCase;
    resetPassword: ResetPasswordUseCase;
  };
  auditLogWriter: AuditLogWriterPort;
  logger: Pick<LoggerPort, "warn">;
  smsCooldownSeconds: number;
  recoveryRateLimit: { enforceSendSource: (ip?: string) => Promise<void> };
  publicSourceIp: (peerIp?: string, forwardedIp?: string) => string | undefined;
  clientService: { getClientByCode: (code: string) => Promise<PublicClientStatusDto | null> };
  humanVerification: Pick<CapService, "ensureActionAllowed" | "isValidSiteKey" | "createChallenge" | "redeemChallenge">;
  humanRiskService: Pick<HumanRiskServicePort, "recordOpenUserInfoLookup">;
  smsChallenge: Pick<SmsChallengeService, "issue">;
  smsLogin: { checkLoginSource: (ip: string | undefined) => Promise<void> };
  userService: {
    getUserMobileByUsername: (username: string) => Promise<string | null>;
    getActiveUserByMobile: (phone: string) => Promise<{ id: number } | null>;
  };
}

export function createOpenHandlers(deps: CreateOpenHandlersDeps) {
  const capabilities: OpenRouteHandler<"capabilities"> = (c) =>
    c.json(resp.ok({ wechatQrEnabled: deps.wechatQrEnabled }), OK);

  const clientStatus: OpenRouteHandler<"clientStatus"> = async (c) => {
    const { clientCode } = c.req.valid("query");
    const client = await deps.clientService.getClientByCode(clientCode);
    const data = client === null ? null : PublicClientStatusDtoSchema.parse(client);
    return c.json(resp.ok(data), OK);
  };

  const maskedMobile: OpenRouteHandler<"maskedMobile"> = async (c) => {
    const { username } = c.req.valid("param");
    const { capToken } = c.req.valid("query");
    const requestContext = getApiAuditRequestContext(c);
    const context = createHumanVerificationContext(requestContext, username);
    const proof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    if (proof) context.imageCaptchaProof = proof;
    await deps.humanVerification
      .ensureActionAllowed(HumanVerificationAction.OpenUserInfoLookup, capToken, context)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    await deps.humanRiskService.recordOpenUserInfoLookup(username, context);
    const mobile = await deps.userService.getUserMobileByUsername(username);
    return c.json(
      resp.ok({
        mobile: maskMobile(mobile),
      }),
      OK,
    );
  };

  const codeSend: OpenRouteHandler<"codeSend"> = async (c) => {
    const { phoneNumber, username, usage, capToken } = c.req.valid("json");
    const requestContext = getApiAuditRequestContext(c);
    const isRecovery = usage === "password_reset";
    const source = deps.publicSourceIp(c.env?.peerIp, c.req.header("X-Real-IP"));
    requestContext.ip = source ?? null;
    const context = createHumanVerificationContext(requestContext, isRecovery ? username : (phoneNumber ?? username));
    const proof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    if (proof) context.imageCaptchaProof = proof;
    context.sms = { usage, username, phoneNumber: isRecovery ? undefined : phoneNumber };
    await deps.humanVerification
      .ensureActionAllowed(HumanVerificationAction.SendSmsCode, capToken, context)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    if (isRecovery) {
      const targetUsername = requireRecoveryUsername(username);
      await deps.recoveryRateLimit.enforceSendSource(source);
      await deps.accountRecovery.requestPasswordResetCode
        .execute({ username: targetUsername }, { requestContext })
        .catch(logDeliveryFailure);
    } else {
      const targetPhoneNumber = requirePhoneNumber(phoneNumber).trim();
      if (!isValidMobileNumber(targetPhoneNumber)) throw new InvalidMobileError("无效手机号");
      await deps.smsLogin.checkLoginSource(source);
      await sendLoginCode(targetPhoneNumber).catch(logDeliveryFailure);
    }
    // The published wait is identical for every target, including targets that received no SMS.
    return c.json(resp.ok({ retryAfterSeconds: deps.smsCooldownSeconds }), OK);

    async function sendLoginCode(phone: string) {
      const user = await deps.userService.getActiveUserByMobile(phone);
      if (!user) return;
      await deps.smsChallenge.issue({ purpose: "login", userId: user.id, phone });
      await deps.auditLogWriter.recordAuditLog(
        withAuditRequestContext(requestContext, buildSmsCodeSendAudit({ phoneNumber: phone, usage, username })),
      );
    }

    function logDeliveryFailure(error: unknown) {
      if (error instanceof CustomError && error.httpStatus < INTERNAL_SERVER_ERROR) return;
      deps.logger.warn(
        {
          ...pickObservabilityContext(requestContext),
          event: SystemLogEvent.PublicSmsDeliveryUnconfirmed,
          usage,
          code: error instanceof CustomError ? error.code : undefined,
        },
        "public SMS delivery unconfirmed",
      );
    }
  };

  const passwordReset: OpenRouteHandler<"passwordReset"> = async (c) => {
    const { username, phoneNumber, code, newPassword, capToken } = c.req.valid("json");
    const requestContext = getApiAuditRequestContext(c);
    requestContext.ip = deps.publicSourceIp(c.env?.peerIp, c.req.header("X-Real-IP")) ?? null;
    const context = createHumanVerificationContext(requestContext, username);
    const proof = c.req.header(IMAGE_CAPTCHA_PROOF_HEADER);
    if (proof) context.imageCaptchaProof = proof;
    await deps.humanVerification
      .ensureActionAllowed(HumanVerificationAction.PasswordReset, capToken, context)
      .catch((error: unknown) => exposeImageCaptchaTicket(c, error));
    const data = await deps.accountRecovery.resetPassword.execute(
      {
        code,
        newPassword,
        phoneNumber,
        username,
      },
      {
        requestContext,
      },
    );
    return c.json(resp.ok(data), OK);
  };

  const capChallenge: OpenRouteHandler<"capChallenge"> = async (c) => {
    const { siteKey } = c.req.valid("param");
    if (!deps.humanVerification.isValidSiteKey(siteKey)) {
      throw new InvalidHumanVerificationSiteError("无效人机校验站点");
    }
    return c.json(await deps.humanVerification.createChallenge(), OK);
  };

  const capRedeem: OpenRouteHandler<"capRedeem"> = async (c) => {
    const { siteKey } = c.req.valid("param");
    if (!deps.humanVerification.isValidSiteKey(siteKey)) {
      throw new InvalidHumanVerificationSiteError("无效人机校验站点");
    }
    const action = c.req.header("X-Cap-Action");
    const result = await deps.humanVerification.redeemChallenge(c.req.valid("json"), action);
    return c.json(result, OK);
  };

  return {
    capabilities,
    capChallenge,
    capRedeem,
    clientStatus,
    codeSend,
    passwordReset,
    maskedMobile,
  };
}

export type OpenHandlers = ReturnType<typeof createOpenHandlers>;
