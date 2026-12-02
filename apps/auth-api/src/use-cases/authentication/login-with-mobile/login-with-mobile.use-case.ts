import { HumanVerificationAction } from "@auth-api/enums/humanVerification.action";
import { buildMobileLoginFailureAudit, buildMobileLoginSuccessAudit } from "@auth-api/services/audit/events/auth.audit";
import { createHumanVerificationContext } from "@auth-api/services/human-verification/human-verification.type";
import { InvalidVerificationCodeError } from "@auth-api/services/mobile/mobile.error";
import { toSessionOrigin } from "@auth-api/services/session/session-origin";
import { runLoginProtectionOperation } from "../login-protection.helper";
import type { LoginWithMobileDeps } from "./login-with-mobile.port";
import type { LoginWithMobileInput, LoginWithMobileOptions, MobileLoginUser } from "./login-with-mobile.type";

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
