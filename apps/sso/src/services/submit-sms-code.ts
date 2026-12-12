import { CommonErrorCode } from "@iam/contracts-core";
import { ServiceError } from "@sso/domain/service-error";
import { request } from "@sso/lib/request";
import { imageCaptchaProofOptions } from "./image-captcha";

export async function submitSmsCode<T = void>(
  path: string,
  body: { code: string },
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
    });
    return options?.parseData ? options.parseData(data) : data;
  } catch (error) {
    if (error instanceof ServiceError) throw error;
    throw new ServiceError("提交结果暂时无法确认", CommonErrorCode.InternalError);
  }
}
