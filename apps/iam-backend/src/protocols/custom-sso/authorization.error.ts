import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { BAD_REQUEST } from "@iam/contracts-core/http";

export class InvalidRedirectUriError extends CustomError {
  constructor(message: string = "非法重定向地址") {
    super(message, {
      code: AuthErrorCode.InvalidRedirectUri,
      httpStatus: BAD_REQUEST,
    });
    this.name = "InvalidRedirectUriError";
  }
}

export class InvalidSsoClientError extends CustomError {
  constructor(message: string = "非法Client") {
    super(message, {
      code: AuthErrorCode.InvalidSsoClient,
      httpStatus: BAD_REQUEST,
    });
    this.name = "InvalidSsoClientError";
  }
}

export class CustomSsoAdmissionUnavailableError extends Error {
  public readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;

  constructor() {
    super("Application admission unavailable");
    this.name = "CustomSsoAdmissionUnavailableError";
  }
}

export class CustomSsoStateUnavailableError extends Error {
  readonly retryability = RETRYABLE_SERVICE_UNAVAILABLE;
  constructor(
    readonly outcome: "unknown" | "corrupt" = "unknown",
    options?: ErrorOptions,
  ) {
    super("Custom SSO state unavailable", options);
  }
}
