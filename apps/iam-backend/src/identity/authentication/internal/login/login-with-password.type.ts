import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface LoginWithPasswordInput {
  username: string;
  password: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface LoginWithPasswordOptions {
  requestContext?: AuditRequestContext;
  existingSessionToken?: string;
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
