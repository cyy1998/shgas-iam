import { CommonErrorCode } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import { CustomError } from "./CustomError";

export class AuthzError extends CustomError {
  public httpCode: number;
  constructor(
    message: string,
    code: string = CommonErrorCode.InternalError,
    httpStatus: number = INTERNAL_SERVER_ERROR,
  ) {
    super(message, { code, httpStatus });
    this.name = "AuthzError";
    this.httpCode = httpStatus;
  }
}
