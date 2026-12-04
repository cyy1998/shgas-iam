import { CommonErrorCode } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";

export interface CustomErrorOptions {
  code?: string;
  httpStatus?: number;
}

export class CustomError extends Error {
  public code: string;
  public httpStatus: number;

  constructor(message: string = "服务器内部错误", codeOrOptions: string | CustomErrorOptions = {}) {
    super(message);
    this.name = "CustomError";

    if (typeof codeOrOptions === "object") {
      this.code = codeOrOptions.code ?? CommonErrorCode.InternalError;
      this.httpStatus = codeOrOptions.httpStatus ?? INTERNAL_SERVER_ERROR;
      return;
    }

    this.code = codeOrOptions;
    this.httpStatus = INTERNAL_SERVER_ERROR;
  }
}
