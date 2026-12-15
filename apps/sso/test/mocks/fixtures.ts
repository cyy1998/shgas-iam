import type { LoginCredentialKeyDescriptor } from "@iam/contracts-auth/login-credential";

export const authenticationConfig = {
  authorizationEndpoint: "/sso/authorize",
  logoutEndpoint: "/sso/logout",
};

export const loginCredentialKey = {
  kid: "test-login-key",
  alg: "SM2-SM4-CBC",
  publicKey:
    "04112ddd8854e8262db2520bba112535844884c03348a45fcf4ee0f9a967979be52bd46caf43be697ae557ed2e4fa5b4dca8d2dbfa08c0f2f710c0f61591bb17dc",
} satisfies LoginCredentialKeyDescriptor;

export const loginCredentialPrivateKeys = {
  [loginCredentialKey.kid]: "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65",
};

export const currentUserInfo = {
  version: 5,
  subjectIdentifier: "00000000-0000-4000-8000-000000000001",
  profile: {
    username: "zhangsan",
    name: "张三",
    phone: "13800000000",
    employments: [],
  },
};

export const resetPasswordMaskedMobile = {
  mobile: "138****0000",
};
