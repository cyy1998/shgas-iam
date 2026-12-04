import { CommonErrorCode } from "@iam/contracts-core";
import { FORBIDDEN } from "@iam/contracts-core/http";
import { AuthzError } from "./AuthzError";

export class AuthzForbiddenError extends AuthzError {
  constructor(message: string = "无权访问") {
    super(message, CommonErrorCode.Forbidden, FORBIDDEN);
    this.name = "AuthzForbiddenError";
  }
}
