import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface LoginWithWechatInput {
  code: string;
}

export interface LoginWithWechatOptions {
  requestContext?: AuditRequestContext;
}

export interface LoginWithWechatResult {
  token: string;
  remainingSeconds?: number;
  isMobileSet: boolean;
}

export interface WechatLoginUser {
  id: number;
  subjectIdentifier: string;
}
