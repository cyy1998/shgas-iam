import { AuthErrorCode } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { serviceErrorMessage, smsSendErrorMessage, smsSubmissionErrorMessage } from "../feedback-policy";
import { HumanVerificationCancelled, ServiceError } from "../service-error";

const retry = "重新获取验证码";

it("suppresses all messages when verification was cancelled", () => {
  const cancelled = new HumanVerificationCancelled();
  expect(serviceErrorMessage(cancelled)).toBeUndefined();
  expect(smsSendErrorMessage(cancelled)).toBeUndefined();
  expect(smsSubmissionErrorMessage(cancelled, retry)).toBeUndefined();
});

it("retains service messages but does not expose other errors", () => {
  const limit = new ServiceError("今日已达上限", AuthErrorCode.SmsDailyLimit);
  expect(serviceErrorMessage(limit, "失败")).toBe(limit.message);
  expect(smsSendErrorMessage(limit)).toBe(limit.message);
  expect(smsSubmissionErrorMessage(limit, retry)).toBe(limit.message);
  const error = new Error("details");
  expect(serviceErrorMessage(error)).toBe("请求失败，请重试");
  expect(serviceErrorMessage(error, "失败")).toBe("失败");
  expect(smsSendErrorMessage(error)).toBe("暂时无法确认短信是否已发送，请检查短信");
});

it("explains invalid codes and distinguishes uncertain submissions", () => {
  expect(smsSubmissionErrorMessage(new ServiceError("错误", AuthErrorCode.InvalidVerificationCode), retry)).toBe(
    "验证码无效，请检查输入，或重新获取验证码。",
  );
  for (const failure of [
    new ServiceError("失败", CommonErrorCode.InternalError),
    new ServiceError("失败", "unknown", undefined, undefined, 500),
  ]) {
    expect(smsSubmissionErrorMessage(failure, retry)).toBe(
      "失败。请先确认变更是否已生效，如需重试，请重新获取验证码。",
    );
  }
  expect(smsSubmissionErrorMessage(new Error(), "在本页重新获取验证码")).toBe(
    "提交结果暂时无法确认。请先确认变更是否已生效，如需重试，请在本页重新获取验证码。",
  );
});
