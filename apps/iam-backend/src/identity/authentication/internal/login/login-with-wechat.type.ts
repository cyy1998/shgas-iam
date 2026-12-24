import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface LoginWithWechatInput {
  code: string;
}

export interface LoginWithWechatOptions {
  requestContext?: AuditRequestContext;
}

export interface WechatLoginUser {
  id: number;
  subjectIdentifier: string;
}
