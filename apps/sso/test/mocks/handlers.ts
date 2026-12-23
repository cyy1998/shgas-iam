import { ClientStatus } from "@iam/contracts-core";
import { HttpResponse, http } from "msw";
import { loginGuardResult, ok } from "./auth";
import { authenticationConfig, currentUserInfo, loginCredentialKey, resetPasswordMaskedMobile } from "./fixtures";

export const handlers = [
  http.get("*/sso/login-guard", () => ok(loginGuardResult())),
  http.get("*/oidc/login-guard", () => HttpResponse.json(loginGuardResult())),
  http.get("*/sso/.well-known/authentication-configuration", () => ok(authenticationConfig)),
  http.get("*/api/iam/auth/capabilities", () => ok({ wechatQrEnabled: false })),
  http.get("*/api/iam/auth/login-credential-key", () => ok(loginCredentialKey)),
  http.get("*/api/iam/sso/user-info", () => ok(currentUserInfo)),
  http.post("*/api/iam/delegations/search", () => ok([])),
  http.post("*/api/iam/auth/sms/send", () => ok({ retryAfterSeconds: 37 })),
  http.post("*/api/iam/auth/recovery/password-reset", () => ok({ passwordReset: true })),
  http.post("*/api/iam/auth/login/password", () => ok({ token: "session", isMobileSet: true, nextStep: "continue" })),
  http.post("*/api/iam/auth/account/mobile/send-code", () => ok({ retryAfterSeconds: 60 })),
  http.post("*/api/iam/auth/account/mobile", () => ok(null)),
  http.get("*/api/iam/auth/client/status", () =>
    ok({
      clientCode: "iam-admin",
      clientName: "IAM 管理后台",
      status: ClientStatus.Enable,
      url: null,
    }),
  ),
  http.get("*/api/iam/auth/recovery/users/:username/masked-mobile", () => ok(resetPasswordMaskedMobile)),
];
