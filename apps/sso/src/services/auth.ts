import { LoginResultSchema, MobileLoginResultSchema } from "@iam/contracts-auth";
import { createPasswordLoginCredential } from "@sso/lib/login-credential";
import { request } from "@sso/lib/request";
import { imageCaptchaProofOptions } from "./image-captcha";

export async function login(
  body: {
    username: string;
    password: string;
    capToken?: string;
    oidcReturn?: string;
  },
  options: { imageCaptchaProof?: string } = {},
) {
  const credential = await createPasswordLoginCredential({
    username: body.username,
    password: body.password,
  });
  const result = await request<unknown>("/auth/login/password", {
    ...imageCaptchaProofOptions(options.imageCaptchaProof),
    method: "POST",
    body: JSON.stringify({
      credential,
      capToken: body.capToken,
      oidcReturn: body.oidcReturn,
    }),
  });
  return LoginResultSchema.parse(result);
}

export async function mobileLogin(
  body: {
    phoneNumber: string;
    code: string;
    capToken?: string;
    oidcReturn?: string;
  },
  options: { imageCaptchaProof?: string } = {},
) {
  const result = await request<unknown>("/auth/login/mobile", {
    ...imageCaptchaProofOptions(options.imageCaptchaProof),
    method: "POST",
    body: JSON.stringify(body),
  });
  return MobileLoginResultSchema.parse(result);
}
