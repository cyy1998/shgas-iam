import { CommonErrorCode, RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";

export class SubjectProjectionNotReadyError extends Error {
  public readonly code = CommonErrorCode.SubjectProjectionNotReady;
  public readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Subject projection is not ready");
    this.name = "SubjectProjectionNotReadyError";
  }
}
