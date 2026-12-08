import { CustomSsoSubjectProjectionSchema } from "@iam/contracts-core/custom-sso-wire";
import { SSO_CLIENT_CODE } from "@sso/constants/config";
import { request } from "@sso/lib/request";
import { submitSmsCode } from "./submit-sms-code";

const rootSessionHeaders = { Client: SSO_CLIENT_CODE };

export async function getCurrentUserInfo() {
  const response = await request<unknown>("/sso/user-info", { suppressErrorMessage: true });
  return CustomSsoSubjectProjectionSchema.parse(response);
}

export function passwordChange(body: { oldPassword: string; newPassword: string }) {
  return request<void>("/auth/account/password", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function mobileSet(body: { phoneNumber: string; code: string }) {
  return submitSmsCode("/auth/account/mobile", body, "重新获取验证码", { headers: rootSessionHeaders });
}

export function sendMobileBindingCode(phoneNumber: string) {
  return request<{ retryAfterSeconds: number }>("/auth/account/mobile/send-code", {
    method: "POST",
    headers: rootSessionHeaders,
    body: JSON.stringify({ phoneNumber }),
  });
}
