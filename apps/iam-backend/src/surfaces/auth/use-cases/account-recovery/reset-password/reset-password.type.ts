import type { ApiRequestContext } from "@backend/surfaces/auth/services/audit/audit.context";

export interface ResetPasswordInput {
  code: string;
  newPassword: string;
  phoneNumber?: string;
  username: string;
}

export interface ResetPasswordOptions {
  requestContext?: ApiRequestContext;
}
