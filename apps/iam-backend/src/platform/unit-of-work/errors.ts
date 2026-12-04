import type { ApiRuntimeError } from "@backend/platform/runtime/errors";
import { CommonErrorCode } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import type { AfterCommitTaskFailure } from "./after-commit";

export class NestedUnitOfWorkError extends Error {
  constructor() {
    super("A UnitOfWork transaction is already active");
    this.name = "NestedUnitOfWorkError";
  }
}

export class AfterCommitRequiredTaskError extends Error implements ApiRuntimeError {
  public code = CommonErrorCode.InternalError;
  public httpStatus = INTERNAL_SERVER_ERROR;
  public readonly failures: readonly AfterCommitTaskFailure[];

  constructor(failures: readonly AfterCommitTaskFailure[]) {
    super("服务器内部错误");
    this.name = "AfterCommitRequiredTaskError";
    this.failures = failures;
  }
}
