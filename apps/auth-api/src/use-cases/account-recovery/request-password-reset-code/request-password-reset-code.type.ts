import type { ApiRequestContext } from "@auth-api/services/audit/audit.context";

export interface RequestPasswordResetCodeInput {
  username?: string;
}

export interface RequestPasswordResetCodeOptions {
  requestContext?: ApiRequestContext;
}
