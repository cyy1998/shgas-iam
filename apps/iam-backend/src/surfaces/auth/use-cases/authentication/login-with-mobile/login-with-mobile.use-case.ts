import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import { HumanVerificationAction } from "@backend/surfaces/auth/enums/humanVerification.action";
import type { AuditLogWriterPort } from "@backend/surfaces/auth/services/audit/audit.context";
import {
  buildMobileLoginFailureAudit,
  buildMobileLoginSuccessAudit,
} from "@backend/surfaces/auth/services/audit/events/auth.audit";
import type { CapService } from "@backend/surfaces/auth/services/human-verification/cap.service";
import type { HumanRiskService } from "@backend/surfaces/auth/services/human-verification/human-risk.service";
import { createHumanVerificationContext } from "@backend/surfaces/auth/services/human-verification/human-verification.type";
import { InvalidVerificationCodeError } from "@backend/surfaces/auth/services/mobile/mobile.error";
import { toSessionOrigin } from "@backend/surfaces/auth/services/session/session-origin";
import type { SmsChallengeService } from "@backend/surfaces/auth/services/sms-challenge/sms-challenge.service";
import type { LoginPrincipalSessionPort, LoginRestrictionPort } from "../login.port";
import { runLoginProtectionOperation } from "../login-protection.helper";
import type { LoginWithMobileInput, LoginWithMobileOptions, MobileLoginUser } from "./login-with-mobile.type";

export interface LoginWithMobileDeps {
  auditLogWriter: AuditLogWriterPort;
  humanRisk: Pick<HumanRiskService, "recordLoginFailure">;
  humanVerification: Pick<CapService, "ensureActionAllowed">;
  loginRestriction: LoginRestrictionPort;
  principalSessions: LoginPrincipalSessionPort;
  users: {
    getActiveUserByMobile: (phoneNumber: string) => Promise<MobileLoginUser | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
  smsChallenge: Pick<SmsChallengeService, "consume">;
}

export function createLoginWithMobileUseCase(deps: LoginWithMobileDeps) {
  async function execute(input: LoginWithMobileInput, options: LoginWithMobileOptions = {}) {
    const requestContext = options.requestContext;
    const phone = input.phoneNumber.trim();
    const context = createHumanVerificationContext(requestContext, phone);
    if (input.imageCaptchaProof) context.imageCaptchaProof = input.imageCaptchaProof;
    await deps.humanVerification.ensureActionAllowed(HumanVerificationAction.MobileLogin, input.capToken, context);

    const activeUser = await deps.users.getActiveUserByMobile(phone);
    const runLoginProtection = <T>(user: MobileLoginUser, operation: () => Promise<T>) =>
      runLoginProtectionOperation({
        operation,
        auditUnavailable: async () => {
          await deps.auditLogWriter.recordAuditLog({
            ...requestContext,
            ...buildMobileLoginFailureAudit(phone, "login_protection_unavailable", user),
          });
        },
      });
    if (activeUser !== null) {
      const restriction = await runLoginProtection(activeUser, () =>
        deps.loginRestriction.getRestriction(activeUser.id),
      );
      if (restriction !== null) {
        await deps.humanRisk.recordLoginFailure(HumanVerificationAction.MobileLogin, context);
        await deps.auditLogWriter.recordAuditLog({
          ...requestContext,
          ...buildMobileLoginFailureAudit(phone, "too_many_login_failures", activeUser),
        });
        throw new InvalidVerificationCodeError();
      }
    }

    if (
      activeUser === null ||
      (await deps.smsChallenge.consume({ purpose: "login", userId: activeUser.id, phone }, input.code)) !== "verified"
    ) {
      await deps.humanRisk.recordLoginFailure(HumanVerificationAction.MobileLogin, context);
      if (activeUser !== null) {
        await runLoginProtection(activeUser, () =>
          deps.loginRestriction.recordFailure({
            userId: activeUser.id,
            triggerMethod: "mobile",
          }),
        );
      }
      await deps.auditLogWriter.recordAuditLog({
        ...requestContext,
        ...buildMobileLoginFailureAudit(phone, "invalid_verification_code", activeUser),
      });
      throw new InvalidVerificationCodeError();
    }
    const loginProfile = await deps.users.getLoginProfileById(activeUser.id);
    // The binding can change while the Redis challenge is consumed or the profile is loaded.
    const currentUser = await deps.users.getActiveUserByMobile(phone);
    if (currentUser?.id !== activeUser.id) {
      await deps.auditLogWriter.recordAuditLog({
        ...requestContext,
        ...buildMobileLoginFailureAudit(phone, "invalid_verification_code", activeUser),
      });
      throw new InvalidVerificationCodeError();
    }
    await runLoginProtection(activeUser, () => deps.loginRestriction.clearLoginState(activeUser.id));
    const { token, remainingSeconds } = await deps.principalSessions.createPrincipalSession(
      activeUser.subjectIdentifier,
      {
        amr: ["sms"],
        origin: toSessionOrigin(requestContext),
      },
    );
    await deps.auditLogWriter.recordAuditLog({
      ...requestContext,
      ...buildMobileLoginSuccessAudit({ ...loginProfile, id: activeUser.id }),
    });
    return {
      token,
      ...(remainingSeconds === undefined ? {} : { remainingSeconds }),
      isMobileSet: loginProfile.mobile !== null,
    };
  }

  return { execute };
}

export type LoginWithMobileUseCase = ReturnType<typeof createLoginWithMobileUseCase>;
