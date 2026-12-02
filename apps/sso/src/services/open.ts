import type { PasswordResetResult } from "@iam/contracts";
import { request } from "@sso/lib/request";
import type { ClientStatusResult, MaskedMobile, SmsUsage } from "@sso/types/api";
import { toQueryString } from "@sso/utils/url";
import { imageCaptchaProofOptions } from "./image-captcha";
import { submitSmsCode } from "./submit-sms-code";

export function sendMessage(
  body: { phoneNumber?: string; username?: string; usage: SmsUsage; capToken?: string },
  imageCaptchaProof?: string,
) {
  return request<void>("/auth/sms/send", {
    ...imageCaptchaProofOptions(imageCaptchaProof),
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function selfMobileSendMsg(
  body: { phoneNumber: string; usage: SmsUsage; capToken?: string },
  imageCaptchaProof?: string,
) {
  return sendMessage(body, imageCaptchaProof);
}

export function passwordReset(
  body: { username: string; phoneNumber?: string; code: string; newPassword: string; capToken?: string },
  imageCaptchaProof?: string,
) {
  return submitSmsCode<PasswordResetResult>("/auth/recovery/password-reset", body, "在本页重新获取验证码", {
    imageCaptchaProof,
    skipAuthRedirect: true,
  });
}

export function clientStatus(
  { clientCode }: { clientCode: string },
  options?: { suppressErrorMessage?: boolean; signal?: AbortSignal },
) {
  const query = toQueryString({ clientCode });
  return request<ClientStatusResult>(`/auth/client/status?${query}`, {
    skipAuthRedirect: true,
    ...options,
  });
}

export function getMaskedMobile(params: { username: string; capToken?: string }, imageCaptchaProof?: string) {
  const qs = toQueryString({ capToken: params.capToken });
  // The inner encoding preserves opaque usernames, including URL dot segments.
  const username = encodeURIComponent(encodeURIComponent(params.username).replace(/\./g, "%2E"));
  return request<MaskedMobile>(`/auth/recovery/users/${username}/masked-mobile?${qs}`, {
    ...imageCaptchaProofOptions(imageCaptchaProof),
    skipAuthRedirect: true,
  });
}
