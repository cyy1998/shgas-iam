import { createPasswordLoginCredential } from "@sso/lib/login-credential";
import { request } from "@sso/lib/request";
import type { LoginPasswordResult } from "@sso/types/api";
import { imageCaptchaProofOptions } from "./image-captcha";

export async function login(
  body: {
    username: string;
    password: string;
    capToken?: string;
  },
  options: { imageCaptchaProof?: string } = {},
) {
  const credential = await createPasswordLoginCredential({
    username: body.username,
    password: body.password,
  });
  return request<LoginPasswordResult>("/auth/login/password", {
    ...imageCaptchaProofOptions(options.imageCaptchaProof),
    method: "POST",
    body: JSON.stringify({
      credential,
      capToken: body.capToken,
    }),
  });
}

export function mobileLogin(
  body: {
    phoneNumber: string;
    code: string;
    capToken?: string;
  },
  options: { imageCaptchaProof?: string } = {},
) {
  return request<LoginPasswordResult>("/auth/login/mobile", {
    ...imageCaptchaProofOptions(options.imageCaptchaProof),
    method: "POST",
    body: JSON.stringify(body),
  });
}
