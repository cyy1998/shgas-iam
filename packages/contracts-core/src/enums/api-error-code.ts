export const CommonErrorCode = {
  InternalError: "COMMON.INTERNAL_ERROR",
  NotFound: "COMMON.NOT_FOUND",
  BadRequest: "COMMON.BAD_REQUEST",
  ValidationFailed: "COMMON.VALIDATION_FAILED",
  Unauthorized: "AUTH.UNAUTHORIZED",
  Forbidden: "AUTH.FORBIDDEN",
  Maintenance: "AUTH.MAINTENANCE",
  SessionInvalid: "SESSION_INVALID",
  SubjectAccessUnavailable: "SUBJECT_ACCESS_UNAVAILABLE",
  SubjectProjectionNotReady: "SUBJECT_PROJECTION_NOT_READY",
} as const;

export type CommonErrorCode = (typeof CommonErrorCode)[keyof typeof CommonErrorCode];
