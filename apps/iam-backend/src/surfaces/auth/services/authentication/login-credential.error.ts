import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { BAD_REQUEST } from "@iam/contracts-core/http";

export class InvalidLoginCredentialError extends CustomError {
  constructor(message: string = "登录凭证无效") {
    super(message, {
      code: AuthErrorCode.InvalidLoginCredential,
      httpStatus: BAD_REQUEST,
    });
    this.name = "InvalidLoginCredentialError";
  }
}
