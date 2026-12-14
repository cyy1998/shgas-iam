import { AuthErrorCode } from "@iam/contracts-auth";
import { expect, it } from "vitest";
import { ServiceError } from "../service-error";
import { smsCooldown } from "../sms-countdown";

it.each([AuthErrorCode.SmsSourceLimit, AuthErrorCode.SmsSendRateLimited])(
  "keeps %s in effect across target changes",
  (code) => {
    expect(smsCooldown(new ServiceError("wait", code, 37))).toEqual({ scope: "source", seconds: 37 });
  },
);

it.each([
  AuthErrorCode.SmsCooldown,
  AuthErrorCode.SmsSendFailed,
  AuthErrorCode.SmsHourlyLimit,
  AuthErrorCode.SmsDailyLimit,
  AuthErrorCode.SmsActivationUnconfirmed,
])("limits %s to the current target", (code) => {
  expect(smsCooldown(new ServiceError("wait", code, 3600))).toEqual({ scope: "target", seconds: 3600 });
});

it("ignores missing retry intervals and unrelated failures", () => {
  expect(smsCooldown(new ServiceError("wait", AuthErrorCode.SmsCooldown))).toBeUndefined();
  expect(smsCooldown(new ServiceError("invalid", AuthErrorCode.InvalidVerificationCode, 10))).toBeUndefined();
  expect(smsCooldown(new Error())).toBeUndefined();
});
