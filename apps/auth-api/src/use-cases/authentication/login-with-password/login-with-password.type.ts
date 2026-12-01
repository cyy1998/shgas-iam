import type { AuditRequestContext } from "@iam/contracts/audit";

export interface LoginWithPasswordInput {
  username: string;
  password: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface LoginWithPasswordOptions {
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
