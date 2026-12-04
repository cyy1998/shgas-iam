import { AuthzMaintenanceError, CustomError } from "@backend/platform/runtime/errors";
import { CommonErrorCode, isRetryableServiceUnavailable } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";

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
  [CommonErrorCode.SubjectAccessUnavailable]: "账号访问状态暂时不可用",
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
  if (!Number.isSafeInteger(retryAfterSeconds) || retryAfterSeconds <= 0)
    throw new Error("retryAfterSeconds must be a positive safe integer");
}
