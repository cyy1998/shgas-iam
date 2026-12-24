import { normalizeSessionOrigin, type SessionOrigin } from "@backend/identity/session-kernel/core";
import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface LoginSession {
  token: string;
  remainingSeconds: number;
}

export interface LoginResult extends LoginSession {
  isMobileSet: boolean;
}

type LoginMethod = "sms" | "pwd" | "oa" | "wechat";
export interface LoginAuthentication {
  amr: readonly [LoginMethod];
  origin?: SessionOrigin;
}

export function authentication(method: LoginMethod, context?: AuditRequestContext): LoginAuthentication {
  return { amr: [method], origin: normalizeSessionOrigin(context) };
}

export type CreatePrincipalSession = (subjectIdentifier: string, auth: LoginAuthentication) => Promise<LoginSession>;

export interface LoginOptions {
  createPrincipalSession: CreatePrincipalSession;
  requestContext?: AuditRequestContext;
}
