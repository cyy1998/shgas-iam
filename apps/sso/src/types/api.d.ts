import type { PublicClientStatusDto } from "@iam/contracts-core";
import type { CustomSsoEmployment, CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";

export type AuthConfig = {
  authorizationEndpoint: string;
  logoutEndpoint: string;
};

export type Employment = CustomSsoEmployment;

export type UserInfo = CustomSsoSubjectProjection;

export type MaskedMobile = {
  mobile: string | null;
};

export type HumanVerificationAction =
  | "passwordReset"
  | "sendSmsCode"
  | "passwordLogin"
  | "wechatBindingPassword"
  | "wechatBindingSmsSend"
  | "wechatBindingSmsVerify"
  | "mobileLogin"
  | "openUserInfoLookup";

export type LoginPasswordResult = {
  isMobileSet: boolean;
};

export type ClientStatusResult = PublicClientStatusDto | null;
