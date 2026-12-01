import type { AuditRequestContext } from "@iam/contracts/audit";

export interface LoginWithMobileInput {
  phoneNumber: string;
  code: string;
  capToken?: string;
  imageCaptchaProof?: string;
}

export interface LoginWithMobileOptions {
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
