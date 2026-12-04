import type { ApiRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";

export interface RequestPasswordResetCodeInput {
  username: string;
}

export interface RequestPasswordResetCodeOptions {
  requestContext?: ApiRequestContext;
}
