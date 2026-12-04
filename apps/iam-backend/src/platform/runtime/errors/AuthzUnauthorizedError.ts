import { CommonErrorCode } from "@iam/contracts-core";
import { UNAUTHORIZED } from "@iam/contracts-core/http";
import { AuthzError } from "./AuthzError";

export class AuthzUnauthorizedError extends AuthzError {
  constructor(message: string = "未登录或登录已过期") {
    super(message, CommonErrorCode.Unauthorized, UNAUTHORIZED);
    this.name = "AuthzUnauthorizedError";
  }
}
