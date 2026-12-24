import type { SessionOrigin, UserSessionBinding } from "@backend/identity/session-kernel/core";

export interface LoginSessionOptions {
  existingSessionToken?: string;
  bindSession?: UserSessionBinding;
}

export interface LoginPrincipalSessions {
  createPrincipalSession(
    subjectIdentifier: string,
    options: LoginSessionOptions & { amr: readonly ["sms" | "pwd" | "oa" | "wechat"]; origin?: SessionOrigin },
  ): Promise<{ token: string; remainingSeconds?: number }>;
}
