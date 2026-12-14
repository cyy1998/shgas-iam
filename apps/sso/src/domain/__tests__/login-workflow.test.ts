import { AuthErrorCode } from "@iam/contracts-auth";
import { expect, it } from "vitest";
import {
  afterPasswordLogin,
  forgotPasswordTarget,
  initialLoginState,
  loginFailure,
  switchLoginMode,
} from "../login-workflow";
import { HumanVerificationCancelled, ServiceError } from "../service-error";

it("only accepts account login methods from the query and restores the selected tab after QR", () => {
  const initial = initialLoginState("?loginType=BMN");
  expect(initial.mode).toBe("PWD");
  const sms = switchLoginMode(initial, "SMS");
  expect(sms).toEqual(initialLoginState("?loginType=SMS"));
  expect(sms.mode).toBe("SMS");
  const qr = switchLoginMode(sms, "wechat");
  expect(qr.showWechatQr).toBe(true);
  expect(switchLoginMode(qr, "wechat")).toEqual(sms);
  expect(switchLoginMode(sms, "BMN")).toEqual(sms);
});

it("only offers binding after a password login without a mobile and blocks switching away", () => {
  expect(afterPasswordLogin({ isMobileSet: true })).toBe("continue");
  const binding = { mode: "BMN", showWechatQr: false } as const;
  expect(afterPasswordLogin({ isMobileSet: false })).toEqual(binding);
  for (const key of ["PWD", "SMS", "wechat"]) expect(switchLoginMode(binding, key)).toEqual(binding);
});

it.each([AuthErrorCode.LoginFailed, AuthErrorCode.InvalidLoginCredential])(
  "shows a modal for credential error %s",
  (code) => {
    const error = new ServiceError("拒绝登录", code);
    expect(loginFailure(error, "password")).toEqual({ kind: "modal", message: "拒绝登录" });
    expect(loginFailure(error, "sms")).toEqual({ kind: "modal", message: "拒绝登录" });
  },
);

it("only shows an invalid-code modal for SMS login and suppresses cancellations", () => {
  const error = new ServiceError("验证码无效", AuthErrorCode.InvalidVerificationCode);
  expect(loginFailure(error, "sms")).toEqual({ kind: "modal", message: error.message });
  expect(loginFailure(error, "password")).toEqual({ kind: "toast", message: error.message });
  expect(loginFailure(new Error(), "password")).toEqual({ kind: "toast", message: "请求失败，请重试" });
  expect(loginFailure(new HumanVerificationCancelled(), "sms")).toBeUndefined();
});

it("preserves the continuation and replaces the username only when supplied", () => {
  expect(forgotPasswordTarget("?oidcReturn=xyz&username=old", "a+b & c")).toBe(
    "/reset-password?oidcReturn=xyz&username=a%2Bb+%26+c",
  );
  expect(forgotPasswordTarget("?ssoReturn=xyz&username=old", "")).toBe("/reset-password?ssoReturn=xyz&username=old");
});
