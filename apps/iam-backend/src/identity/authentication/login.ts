import type { SessionOrigin } from "@backend/identity/session-kernel";

export { LoginFailedError } from "./internal/login/login.error";
export { InvalidLoginCredentialError } from "./internal/login/login-credential.error";
export { createLoginCredentialParser, type LoginCredentialParser } from "./internal/login/login-credential.parser";
export { LoginProtectionUnavailableError } from "./internal/login/login-protection.error";
export type {
  AuthenticationLoginFailureStatus,
  AuthenticationLoginRestrictionStatus,
} from "./internal/login/login-restriction.type";
export {
  createLoginWithMobileUseCase,
  type LoginWithMobileDeps,
  type LoginWithMobileUseCase,
} from "./internal/login/login-with-mobile.use-case";
export {
  createLoginWithOaUseCase,
  type LoginWithOaDeps,
  type LoginWithOaUseCase,
} from "./internal/login/login-with-oa.use-case";
export {
  createLoginWithPasswordUseCase,
  type LoginWithPasswordDeps,
  type LoginWithPasswordUseCase,
} from "./internal/login/login-with-password.use-case";
export { createLoginWithWechatUseCase, type LoginWithWechatUseCase } from "./internal/login/login-with-wechat.use-case";
export { createUserSessionAuthenticationAdapter } from "./internal/login/user-session.adapter";

export interface LoginPrincipalSessions {
  createPrincipalSession(
    subjectIdentifier: string,
    options: { amr: readonly ["sms" | "pwd" | "oa" | "wechat"]; origin?: SessionOrigin; existingSessionToken?: string },
  ): Promise<{ token: string; remainingSeconds?: number }>;
}
