import type { AuditRequestContext } from "@iam/contracts-directory/audit";

export interface RequestPasswordResetCodeInput {
  username: string;
}

export interface RequestPasswordResetCodeOptions {
  requestContext?: AuditRequestContext;
}
