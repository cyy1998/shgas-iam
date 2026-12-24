import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { LoginSessionOptions } from "./login-principal-sessions.type";

export interface LoginWithMobileInput {
  phoneNumber: string;
  code: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface LoginWithMobileOptions extends LoginSessionOptions {
  requestContext?: AuditRequestContext;
}

export interface LoginWithMobileResult {
  token: string;
  isMobileSet: boolean;
}

export interface MobileLoginUser {
  id: number;
  subjectIdentifier: string;
  name?: string | null;
}
