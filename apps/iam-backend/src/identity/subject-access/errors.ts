import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CommonErrorCode, RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { SUBJECT_ACCESS_DISABLED } from "@iam/contracts-core/subject-access";

export class SubjectAccessDisabledError extends Error {
  readonly code = SUBJECT_ACCESS_DISABLED;

  constructor() {
    super("Subject access is disabled");
    this.name = "SubjectAccessDisabledError";
  }
}

export class SubjectAccessUnavailableError extends Error {
  readonly code = CommonErrorCode.SubjectAccessUnavailable;
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor(cause?: unknown) {
    super("Subject access is unavailable");
    this.name = "SubjectAccessUnavailableError";
    this.cause = cause;
  }
}

export class IamRootClientUnauthorizedError extends AuthzUnauthorizedError {
  constructor(message = "未登录") {
    super(message);
    this.name = "IamRootClientUnauthorizedError";
  }
}
