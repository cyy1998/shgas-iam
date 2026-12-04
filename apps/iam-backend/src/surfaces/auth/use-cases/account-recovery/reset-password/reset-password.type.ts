import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface ResetPasswordInput {
  code: string;
  newPassword: string;
  phoneNumber?: string;
  username: string;
}

export interface ResetPasswordOptions {
  requestContext?: AuditRequestContext;
}
