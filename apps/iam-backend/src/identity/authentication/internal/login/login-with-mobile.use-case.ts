import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import type { AuditLogWriter } from "@backend/platform/runtime/audit";
import { MOBILE_NUMBER_REGEX, normalizeMobileNumber } from "@iam/contracts-auth";
import type { HumanVerification } from "../../human-verification";
import { buildMobileLoginFailureAudit, buildMobileLoginSuccessAudit } from "../auth.audit";
import { HumanVerificationAction } from "../human-verification/human-verification-action";
import { InvalidVerificationCodeError } from "../sms-challenge/mobile.error";
import type { SmsChallengeService } from "../sms-challenge/sms-challenge.service";
import { runLoginProtectionOperation } from "./login-protection.helper";
import type { AuthenticationLoginRestriction } from "./login-restriction.type";
import { authentication, type LoginOptions, type LoginResult } from "./login-session";
import type { LoginWithMobileInput, MobileLoginUser } from "./login-with-mobile.type";

export interface LoginWithMobileDeps {
  auditLogWriter: AuditLogWriter;
  humanVerification: Pick<HumanVerification, "beginLoginAttempt">;
  loginRestriction: AuthenticationLoginRestriction;
  users: {
    getActiveUserByMobile: (phoneNumber: string) => Promise<MobileLoginUser | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
  smsChallenge: Pick<SmsChallengeService, "consume">;
}

export function createLoginWithMobileUseCase(deps: LoginWithMobileDeps) {
  async function execute(
    input: LoginWithMobileInput,
    { requestContext, createPrincipalSession }: LoginOptions,
  ): Promise<LoginResult> {
    const phone = normalizeMobileNumber(input.phoneNumber);
    const humanAttempt = await deps.humanVerification.beginLoginAttempt(
      HumanVerificationAction.MobileLogin,
      phone,
      input,
      { requestContext },
    );

    const activeUser = MOBILE_NUMBER_REGEX.test(phone) ? await deps.users.getActiveUserByMobile(phone) : null;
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
        await humanAttempt.recordFailure();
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
      await humanAttempt.recordFailure();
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
    const session = await createPrincipalSession(activeUser.subjectIdentifier, authentication("sms", requestContext));
    await deps.auditLogWriter.recordAuditLog({
      ...requestContext,
      ...buildMobileLoginSuccessAudit({ ...loginProfile, id: activeUser.id }),
    });
    return { ...session, isMobileSet: loginProfile.mobile !== null };
  }

  return { execute };
}

export type LoginWithMobileUseCase = ReturnType<typeof createLoginWithMobileUseCase>;
