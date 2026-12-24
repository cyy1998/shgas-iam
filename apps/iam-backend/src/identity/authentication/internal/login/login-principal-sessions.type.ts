import type { SessionOrigin, UserSessionBinding } from "@backend/identity/session-kernel/core";

export interface LoginSessionOptions {
  existingSessionToken?: string;
  bindSession?: UserSessionBinding;
}

export interface LoginSession {
  token: string;
  remainingSeconds: number;
}

export interface LoginResult extends LoginSession {
  isMobileSet: boolean;
}

export interface LoginPrincipalSessions {
  createPrincipalSession(
    subjectIdentifier: string,
    options: LoginSessionOptions & { amr: readonly ["sms" | "pwd" | "oa" | "wechat"]; origin?: SessionOrigin },
  ): Promise<LoginSession>;
}
