import type { SessionOrigin } from "@backend/identity/session-kernel";

export interface LoginPrincipalSessions {
  createPrincipalSession(
    subjectIdentifier: string,
    options: { amr: readonly ["sms" | "pwd" | "oa" | "wechat"]; origin?: SessionOrigin; existingSessionToken?: string },
  ): Promise<{ token: string; remainingSeconds?: number }>;
}
