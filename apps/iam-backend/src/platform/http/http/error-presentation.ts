export const VALIDATION_FAILURE_MESSAGE = "请求参数不合法";
export const SUBJECT_ACCESS_UNAVAILABLE_MESSAGE = "账号访问状态暂时不可用";

export function isPositiveRetryAfterSeconds(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0;
}
