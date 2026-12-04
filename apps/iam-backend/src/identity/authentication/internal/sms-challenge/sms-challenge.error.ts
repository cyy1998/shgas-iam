import { CustomError } from "@backend/platform/runtime/errors";
import { AuthErrorCode } from "@iam/contracts-auth";
import { BAD_REQUEST, SERVICE_UNAVAILABLE, TOO_MANY_REQUESTS } from "@iam/contracts-core/http";

export class SmsSendRateLimitError extends CustomError {
  constructor(public readonly retryAfterSeconds: number) {
    super("当前网络发码请求过于频繁，请稍后重试", {
      code: AuthErrorCode.SmsSendRateLimited,
      httpStatus: TOO_MANY_REQUESTS,
    });
    this.name = "SmsSendRateLimitError";
  }
}

export class SmsQuotaError extends CustomError {
  constructor(
    window: "hour" | "day",
    public readonly retryAfterSeconds: number,
  ) {
    super(`该手机号${window === "hour" ? "一小时内" : "一天内"}发送次数已达上限，请稍后重试`, {
      code: window === "hour" ? AuthErrorCode.SmsHourlyLimit : AuthErrorCode.SmsDailyLimit,
      httpStatus: TOO_MANY_REQUESTS,
    });
    this.name = "SmsQuotaError";
  }
}

export class SmsChallengeExpiredError extends CustomError {
  constructor() {
    super("短信验证码已过期，请重新获取", { code: AuthErrorCode.SmsChallengeExpired, httpStatus: BAD_REQUEST });
    this.name = "SmsChallengeExpiredError";
  }
}

export class SmsActivationUnconfirmedError extends CustomError {
  constructor(public readonly retryAfterSeconds: number) {
    super("短信发送结果待确认，若收到验证码可尝试提交，请勿立即重发", {
      code: AuthErrorCode.SmsActivationUnconfirmed,
      httpStatus: SERVICE_UNAVAILABLE,
    });
    this.name = "SmsActivationUnconfirmedError";
  }
}
