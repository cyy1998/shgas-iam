import { CommonErrorCode } from "../enums/api-error-code";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "../retryable-service-unavailable";

export class SubjectProjectionNotReadyError extends Error {
  public readonly code = CommonErrorCode.SubjectProjectionNotReady;
  public readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Subject projection is not ready");
    this.name = "SubjectProjectionNotReadyError";
  }
}
