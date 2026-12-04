import { AuthErrorCode } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { INTERNAL_SERVER_ERROR } from "@iam/contracts-core/http";
import { request, ServiceError } from "@sso/lib/request";
import { message } from "antd";
import { imageCaptchaProofOptions } from "./image-captcha";

export async function submitSmsCode<T = void>(
  path: string,
  body: { code: string },
  getNewCode: string,
  options?: {
    headers?: Record<string, string>;
    imageCaptchaProof?: string;
    skipAuthRedirect?: boolean;
    parseData?: (data: unknown) => T;
  },
) {
  const proof = imageCaptchaProofOptions(options?.imageCaptchaProof);
  try {
    const data = await request<T>(path, {
      ...proof,
      skipAuthRedirect: options?.skipAuthRedirect,
      method: "POST",
      headers: { ...options?.headers, ...proof.headers },
      body: JSON.stringify(body),
      suppressErrorMessage: true,
    });
    return options?.parseData ? options.parseData(data) : data;
  } catch (error) {
    const failure =
      error instanceof ServiceError ? error : new ServiceError("提交结果暂时无法确认", CommonErrorCode.InternalError);
    if (failure.code === AuthErrorCode.HumanVerificationRequired) throw failure;
    if (failure.code === AuthErrorCode.InvalidVerificationCode) {
      message.error(`验证码无效，请检查输入，或${getNewCode}。`);
    } else if (failure.code === CommonErrorCode.InternalError || (failure.httpStatus ?? 0) >= INTERNAL_SERVER_ERROR) {
      message.error(`${failure.message}。请先确认变更是否已生效，如需重试，请${getNewCode}。`);
    } else {
      message.error(failure.message);
    }
    throw failure;
  }
}
