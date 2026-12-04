import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { BAD_REQUEST } from "@iam/contracts-core/http";

export class LoginFailedError extends CustomError {
  constructor(message: string = "登录失败") {
    super(message, {
      code: AuthErrorCode.LoginFailed,
      httpStatus: BAD_REQUEST,
    });
    this.name = "LoginFailedError";
  }
}
