import { AuthErrorCode } from "@iam/contracts-auth";
import { ServiceError } from "./service-error";

const SMS_SOURCE_WAIT_CODES = new Set<string | number>([
  AuthErrorCode.SmsSourceLimit,
  AuthErrorCode.SmsSendRateLimited,
]);
const SMS_TARGET_WAIT_CODES = new Set<string | number>([
  AuthErrorCode.SmsCooldown,
  AuthErrorCode.SmsSendFailed,
  AuthErrorCode.SmsHourlyLimit,
  AuthErrorCode.SmsDailyLimit,
  AuthErrorCode.SmsActivationUnconfirmed,
]);

export function smsCooldown(error: unknown): { scope: "source" | "target"; seconds: number } | undefined {
  if (!(error instanceof ServiceError) || error.retryAfterSeconds === undefined) return;
  if (SMS_SOURCE_WAIT_CODES.has(error.code)) return { scope: "source", seconds: error.retryAfterSeconds };
  if (SMS_TARGET_WAIT_CODES.has(error.code)) return { scope: "target", seconds: error.retryAfterSeconds };
}
