import { AuthzMaintenanceError, CustomError } from "@backend/platform/runtime/errors";
import { CommonErrorCode, isRetryableServiceUnavailable } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import { isPositiveRetryAfterSeconds, SUBJECT_ACCESS_UNAVAILABLE_MESSAGE } from "./error-presentation";

export interface MapRetryableUnavailableErrorOptions {
  readonly retryAfterSeconds: number;
}

type RetryableUnavailableCode =
  | typeof CommonErrorCode.InternalError
  | typeof CommonErrorCode.SubjectAccessUnavailable
  | typeof CommonErrorCode.SubjectProjectionNotReady;

class RetryableUnavailableError extends CustomError {
  public readonly retryAfterSeconds: number;

  constructor(
    code: RetryableUnavailableCode | typeof CommonErrorCode.Maintenance,
    message: string,
    retryAfterSeconds: number,
  ) {
    super(message, {
      code,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = "RetryableUnavailableError";
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

const unavailableMessages: Record<RetryableUnavailableCode, string> = {
  [CommonErrorCode.InternalError]: "服务暂时不可用",
  [CommonErrorCode.SubjectAccessUnavailable]: SUBJECT_ACCESS_UNAVAILABLE_MESSAGE,
  [CommonErrorCode.SubjectProjectionNotReady]: "主体信息暂未就绪",
};

export function mapRetryableUnavailableError(
  error: unknown,
  { retryAfterSeconds }: MapRetryableUnavailableErrorOptions,
) {
  if (error instanceof AuthzMaintenanceError) {
    assertRetryAfterSeconds(retryAfterSeconds);
    return new RetryableUnavailableError(CommonErrorCode.Maintenance, error.message, retryAfterSeconds);
  }

  const code = classifyUnavailable(error);
  if (code === undefined) return error;

  assertRetryAfterSeconds(retryAfterSeconds);
  return new RetryableUnavailableError(code, unavailableMessages[code], retryAfterSeconds);
}

function classifyUnavailable(error: unknown): RetryableUnavailableCode | undefined {
  if (!isRetryableServiceUnavailable(error)) return undefined;
  const code = "code" in error ? error.code : undefined;
  if (code === CommonErrorCode.SubjectAccessUnavailable || code === CommonErrorCode.SubjectProjectionNotReady)
    return code;
  return CommonErrorCode.InternalError;
}

function assertRetryAfterSeconds(retryAfterSeconds: number) {
  if (!isPositiveRetryAfterSeconds(retryAfterSeconds))
    throw new Error("retryAfterSeconds must be a positive safe integer");
}
