import { CommonErrorCode } from "@iam/contracts-core";
import { BAD_REQUEST } from "@iam/contracts-core/http";
import { CustomError } from "./CustomError";

export class BadRequestError extends CustomError {
  constructor(message: string = "请求参数错误") {
    super(message, {
      code: CommonErrorCode.BadRequest,
      httpStatus: BAD_REQUEST,
    });
    this.name = "BadRequestError";
  }
}
