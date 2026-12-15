import { CommonErrorCode } from "./enums/api-error-code";
import { isRetryableServiceUnavailable } from "./retryable-service-unavailable";

export const SUBJECT_ACCESS_DISABLED = "SUBJECT_ACCESS_DISABLED";

export function isSubjectAccessUnavailableError(error: unknown): boolean {
  return (
    isRetryableServiceUnavailable(error) && "code" in error && error.code === CommonErrorCode.SubjectAccessUnavailable
  );
}
