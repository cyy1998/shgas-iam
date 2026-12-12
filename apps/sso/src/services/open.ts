import { PasswordResetResultSchema, type PublicSmsUsage, SmsSendResultSchema } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { ServiceError } from "@sso/domain/service-error";
import { request } from "@sso/lib/request";
import type { ClientStatusResult, MaskedMobile } from "@sso/types/api";
import { imageCaptchaProofOptions } from "./image-captcha";
import { submitSmsCode } from "./submit-sms-code";

export async function sendMessage(
  body: { phoneNumber?: string; username?: string; usage: PublicSmsUsage; capToken?: string },
  imageCaptchaProof?: string,
) {
  const data = await request<unknown>("/auth/sms/send", {
    ...imageCaptchaProofOptions(imageCaptchaProof),
    method: "POST",
    body: JSON.stringify(body),
  });
  const parsed = SmsSendResultSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  throw new ServiceError("短信发送结果暂时无法确认，请检查短信", CommonErrorCode.InternalError);
}

export function passwordReset(
  body: { username: string; phoneNumber?: string; code: string; newPassword: string; capToken?: string },
  imageCaptchaProof?: string,
) {
  return submitSmsCode("/auth/recovery/password-reset", body, {
    imageCaptchaProof,
    skipAuthRedirect: true,
    parseData: PasswordResetResultSchema.parse,
  });
}

export function clientStatus({ clientCode }: { clientCode: string }, options?: { signal?: AbortSignal }) {
  const query = new URLSearchParams({ clientCode });
  return request<ClientStatusResult>(`/auth/client/status?${query}`, {
    skipAuthRedirect: true,
    ...options,
  });
}

export function getMaskedMobile(params: { username: string; capToken?: string }, imageCaptchaProof?: string) {
  const qs = new URLSearchParams();
  if (params.capToken !== undefined) qs.set("capToken", params.capToken);
  // The inner encoding preserves opaque usernames, including URL dot segments.
  const username = encodeURIComponent(encodeURIComponent(params.username).replace(/\./g, "%2E"));
  return request<MaskedMobile>(`/auth/recovery/users/${username}/masked-mobile?${qs}`, {
    ...imageCaptchaProofOptions(imageCaptchaProof),
    skipAuthRedirect: true,
  });
}
