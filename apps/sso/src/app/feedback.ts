import { AuthErrorCode } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import { HumanVerificationCancelled, ServiceError } from "@sso/utils/service-error";
import { message } from "antd";

export function reportServiceError(error: unknown, fallback = "请求失败，请重试") {
  if (error instanceof HumanVerificationCancelled) return;
  message.error(error instanceof ServiceError ? error.message : fallback);
}

export function reportSmsSendError(error: unknown) {
  reportServiceError(error, "暂时无法确认短信是否已发送，请检查短信");
}

export function reportSmsSubmissionError(error: unknown, getNewCode: string) {
  if (error instanceof HumanVerificationCancelled) return;
  const failure =
    error instanceof ServiceError ? error : new ServiceError("提交结果暂时无法确认", CommonErrorCode.InternalError);
  if (failure.code === AuthErrorCode.InvalidVerificationCode) {
    message.error(`验证码无效，请检查输入，或${getNewCode}。`);
  } else if (failure.code === CommonErrorCode.InternalError || (failure.httpStatus ?? 0) >= INTERNAL_SERVER_ERROR) {
    message.error(`${failure.message}。请先确认变更是否已生效，如需重试，请${getNewCode}。`);
  } else {
    reportServiceError(failure);
  }
}
