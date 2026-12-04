import { AuthErrorCode } from "@iam/contracts-auth";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { CustomError } from "@iam/runtime/errors";

export class LoginProtectionUnavailableError extends CustomError {
  constructor(cause?: unknown) {
    super("登录保护服务暂时不可用，请稍后再试", {
      code: AuthErrorCode.LoginProtectionUnavailable,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = "LoginProtectionUnavailableError";
    this.cause = cause;
  }
}
