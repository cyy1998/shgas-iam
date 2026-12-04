import type { SessionOrigin } from "@backend/surfaces/auth/services/session/session-origin";
import type { AuthenticationLoginFailureStatus, AuthenticationLoginRestrictionStatus } from "./login-restriction.type";

export interface LoginRestrictionPort {
  recordFailure(input: {
    userId: number;
    triggerMethod: "mobile" | "password";
  }): Promise<AuthenticationLoginFailureStatus>;
  clearLoginState(userId: number): Promise<unknown>;
  getRestriction(userId: number): Promise<AuthenticationLoginRestrictionStatus | null>;
}

export interface LoginPrincipalSessionPort {
  createPrincipalSession(
    subjectIdentifier: string,
    options: { amr: readonly ["sms" | "pwd" | "oa" | "wechat"]; origin?: SessionOrigin },
  ): Promise<{ token: string; remainingSeconds?: number }>;
}
