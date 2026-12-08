import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  { input: "unset", value: undefined },
  { input: "empty", value: "" },
  { input: "whitespace-only", value: " \t " },
])("uses default branding, SSO and Portal settings for $input overrides", async ({ value }) => {
  vi.stubEnv("IAM_ADMIN_WEB_APP_TITLE", value);
  vi.stubEnv("IAM_ADMIN_WEB_BRAND_NAME", value);
  vi.stubEnv("IAM_ADMIN_WEB_SSO_AUTHORIZE_URL", value);
  vi.stubEnv("IAM_ADMIN_WEB_SSO_LOGOUT_URL", value);
  vi.stubEnv("IAM_ADMIN_WEB_CLIENT_CODE", value);
  vi.stubEnv("IAM_ADMIN_WEB_PORTAL_USER_INFO_URL", value);

  const config = await import("../config");

  expect(config).toMatchObject({
    APP_TITLE: "IAM 管理员平台",
    BRAND_NAME: "IAM",
    SSO_AUTHORIZE_URL: "/sso/authorize",
    SSO_LOGOUT_URL: "/sso/logout",
    SSO_CLIENT_CODE: "iam-admin",
    PORTAL_USER_INFO_URL: "/portal/userInfo",
  });
});

it("trims configured branding, SSO and Portal settings", async () => {
  vi.stubEnv("IAM_ADMIN_WEB_APP_TITLE", " Example Admin ");
  vi.stubEnv("IAM_ADMIN_WEB_BRAND_NAME", " Example ");
  vi.stubEnv("IAM_ADMIN_WEB_SSO_AUTHORIZE_URL", " https://login.example/sso/authorize ");
  vi.stubEnv("IAM_ADMIN_WEB_SSO_LOGOUT_URL", " https://login.example/sso/logout ");
  vi.stubEnv("IAM_ADMIN_WEB_CLIENT_CODE", " custom-admin ");
  vi.stubEnv("IAM_ADMIN_WEB_PORTAL_USER_INFO_URL", " https://portal.example/profile ");

  const config = await import("../config");

  expect(config).toMatchObject({
    APP_TITLE: "Example Admin",
    BRAND_NAME: "Example",
    SSO_AUTHORIZE_URL: "https://login.example/sso/authorize",
    SSO_LOGOUT_URL: "https://login.example/sso/logout",
    SSO_CLIENT_CODE: "custom-admin",
    PORTAL_USER_INFO_URL: "https://portal.example/profile",
  });
});

it.each([
  { value: undefined, prefix: "/api/iam" },
  { value: "", prefix: "" },
  { value: " \t ", prefix: "" },
  { value: "/", prefix: "" },
  { value: " /custom/api/ ", prefix: "/custom/api" },
])("normalizes API prefix $value to $prefix", async ({ value, prefix }) => {
  vi.stubEnv("IAM_ADMIN_WEB_API_PREFIX", value);

  const { API_PREFIX } = await import("../config");

  expect(API_PREFIX).toBe(prefix);
});
