import { AuthErrorCode } from "@iam/contracts-auth";
import type { LoginPasswordResult } from "@sso/types/api";
import { serviceErrorMessage } from "./feedback-policy";
import { ServiceError } from "./service-error";

type LoginState = { mode: "PWD" | "SMS"; showWechatQr: boolean } | { mode: "BMN"; showWechatQr: false };

export function initialLoginState(search: string): LoginState {
  const loginType = new URLSearchParams(search).get("loginType");
  return { mode: loginType === "SMS" ? "SMS" : "PWD", showWechatQr: false };
}

export function switchLoginMode(state: LoginState, key: string): LoginState {
  if (state.mode === "BMN") return state;
  if (key === "wechat") return { ...state, showWechatQr: !state.showWechatQr };
  if (key === "SMS" || key === "PWD") return { mode: key, showWechatQr: false };
  return state;
}

export function afterPasswordLogin(result: LoginPasswordResult) {
  return result.isMobileSet ? "continue" : ({ mode: "BMN", showWechatQr: false } as const);
}

export function loginFailure(error: unknown, method: "password" | "sms") {
  const message = serviceErrorMessage(error);
  if (message === undefined) return;
  const credentialFailure =
    error instanceof ServiceError &&
    (error.code === AuthErrorCode.LoginFailed ||
      error.code === AuthErrorCode.InvalidLoginCredential ||
      (method === "sms" && error.code === AuthErrorCode.InvalidVerificationCode));
  return { kind: credentialFailure ? "modal" : "toast", message } as const;
}

export function forgotPasswordTarget(search: string, username?: string) {
  const params = new URLSearchParams(search);
  if (username) params.set("username", username);
  return `/reset-password?${params.toString()}`;
}
