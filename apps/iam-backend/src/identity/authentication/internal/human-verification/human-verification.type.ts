import type { PublicSmsUsage } from "@iam/contracts-auth";
import type { SystemConfigValueMap } from "@iam/contracts-directory";
import type { HumanVerificationAction } from "./human-verification-action";

export type HumanVerificationContext = {
  subject?: string;
  imageCaptchaProof?: string;
  wechatQrRequestId?: string;
  sms?: { usage: PublicSmsUsage; username?: string; phoneNumber?: string };
  ip?: string;
  requestId?: string | null;
  traceId?: string | null;
};

export type LoginRiskAction =
  | HumanVerificationAction.PasswordLogin
  | HumanVerificationAction.MobileLogin
  | HumanVerificationAction.WechatBindingPassword
  | HumanVerificationAction.WechatBindingSmsVerify;

export type HumanVerificationConfig = SystemConfigValueMap["human_verification"];
