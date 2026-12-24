import type { AuditRequestContext } from "@iam/contracts-directory/audit";
import type { LoginSessionOptions } from "./login-principal-sessions.type";

export interface LoginWithPasswordInput {
  username: string;
  password: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface LoginWithPasswordOptions extends LoginSessionOptions {
  requestContext?: AuditRequestContext;
}

export interface LoginWithPasswordResult {
  token: string;
  isMobileSet: boolean;
}

export interface PasswordLoginUser {
  id: number;
  subjectIdentifier: string;
  username: string;
  name?: string | null;
}
