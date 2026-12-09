import type { PublishedUserLoginProfile } from "@backend/directory/domain/user";
import { UserNotFoundError } from "@backend/directory/domain/user";
import type { AuditLogWriter } from "@backend/platform/db/audit";
import type { LoginPrincipalSessions } from "../../login";
import { buildPasswordLoginFailureAudit, buildPasswordLoginSuccessAudit } from "../auth.audit";
import type { CapService } from "../human-verification/cap.service";
import type { HumanRiskService } from "../human-verification/human-risk.service";
import { isHumanVerificationRequiredError } from "../human-verification/human-verification.error";
import { createHumanVerificationContext } from "../human-verification/human-verification.type";
import { HumanVerificationAction } from "../human-verification/human-verification-action";
import { LoginFailedError } from "./login.error";
import { runLoginProtectionOperation } from "./login-protection.helper";
import type {
  AuthenticationLoginFailureStatus,
  AuthenticationLoginRestriction,
  AuthenticationLoginRestrictionStatus,
} from "./login-restriction.type";
import { formatLoginFailureMessage, formatTemporaryLoginRestrictionMessage } from "./login-restriction-message";
import type { LoginWithPasswordInput, LoginWithPasswordOptions, PasswordLoginUser } from "./login-with-password.type";
import { toSessionOrigin } from "./session-origin";

export interface LoginWithPasswordDeps {
  auditLogWriter: AuditLogWriter;
  humanRisk: Pick<HumanRiskService, "recordLoginFailure">;
  humanVerification: Pick<CapService, "ensureActionAllowed">;
  loginRestriction: AuthenticationLoginRestriction;
  principalSessions: LoginPrincipalSessions;
  verifyUserPassword: (user: { password: string | null }, password: string) => Promise<boolean>;
  users: {
    getActiveUserByUsername: (username: string) => Promise<PasswordLoginUser | null>;
    getActivePasswordHashByUserId: (userId: number) => Promise<{ password: string | null } | null>;
    getLoginProfileById: (userId: number) => Promise<PublishedUserLoginProfile>;
  };
}

export function createLoginWithPasswordUseCase(deps: LoginWithPasswordDeps) {
  async function execute(input: LoginWithPasswordInput, options: LoginWithPasswordOptions = {}) {
    const requestContext = options.requestContext;
    const context = createHumanVerificationContext(requestContext, input.username);
    if (input.imageCaptchaProof) context.imageCaptchaProof = input.imageCaptchaProof;
    await deps.humanVerification.ensureActionAllowed(HumanVerificationAction.PasswordLogin, input.capToken, context);

    let activeUser = null;
    try {
      activeUser = await deps.users.getActiveUserByUsername(input.username);
      if (activeUser === null) {
        throw new UserNotFoundError("用户不存在");
      }
    } catch (error) {
      if (!isHumanVerificationRequiredError(error)) {
        await deps.humanRisk.recordLoginFailure(HumanVerificationAction.PasswordLogin, context);
        await deps.auditLogWriter.recordAuditLog({
          ...requestContext,
          ...buildPasswordLoginFailureAudit(input.username, "user_lookup_failed"),
        });
      }
      throw error;
    }
    const runLoginProtection = <T>(operation: () => Promise<T>) =>
      runLoginProtectionOperation({
        operation,
        auditUnavailable: async () => {
          await deps.auditLogWriter.recordAuditLog({
            ...requestContext,
            ...buildPasswordLoginFailureAudit(input.username, "login_protection_unavailable", activeUser),
          });
        },
      });
    const restriction: AuthenticationLoginRestrictionStatus | null = await runLoginProtection(() =>
      deps.loginRestriction.getRestriction(activeUser.id),
    );
    if (restriction !== null) {
      await deps.auditLogWriter.recordAuditLog({
        ...requestContext,
        ...buildPasswordLoginFailureAudit(input.username, "too_many_login_failures", activeUser),
      });
      throw new LoginFailedError(formatTemporaryLoginRestrictionMessage(restriction));
    }
    const passwordRecord = await deps.users.getActivePasswordHashByUserId(activeUser.id);
    if (passwordRecord === null) {
      throw new UserNotFoundError("用户不存在");
    }
    const isMatch = await deps.verifyUserPassword(passwordRecord, input.password);
    if (!isMatch) {
      await deps.humanRisk.recordLoginFailure(HumanVerificationAction.PasswordLogin, context);
      const failureResult: AuthenticationLoginFailureStatus = await runLoginProtection(() =>
        deps.loginRestriction.recordFailure({
          userId: activeUser.id,
          triggerMethod: "password",
        }),
      );
      await deps.auditLogWriter.recordAuditLog({
        ...requestContext,
        ...buildPasswordLoginFailureAudit(input.username, "invalid_password", activeUser),
      });
      throw new LoginFailedError(formatLoginFailureMessage("密码错误", failureResult));
    }

    const loginProfile = await deps.users.getLoginProfileById(activeUser.id);
    await runLoginProtection(() => deps.loginRestriction.clearLoginState(activeUser.id));
    const { token, remainingSeconds } = await deps.principalSessions.createPrincipalSession(
      activeUser.subjectIdentifier,
      {
        amr: ["pwd"],
        origin: toSessionOrigin(requestContext),
        ...(options.existingSessionToken ? { existingSessionToken: options.existingSessionToken } : {}),
      },
    );
    await deps.auditLogWriter.recordAuditLog({
      ...requestContext,
      ...buildPasswordLoginSuccessAudit({ ...loginProfile, id: activeUser.id }),
    });
    return {
      token,
      ...(remainingSeconds === undefined ? {} : { remainingSeconds }),
      isMobileSet: loginProfile.mobile !== null,
    };
  }

  return { execute };
}

export type LoginWithPasswordUseCase = ReturnType<typeof createLoginWithPasswordUseCase>;
