import { afterEach, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

it.each([
  { value: "1", expected: 1 },
  { value: " 2500 ", expected: 2500 },
  { value: "2147483647", expected: 2_147_483_647 },
])("uses the configured Cap solve timeout $value", async ({ value, expected }) => {
  vi.stubEnv("IAM_SSO_WEB_CAP_TIMEOUT_MS", value);

  const { CAP_TIMEOUT_MS } = await import("../config");

  expect(CAP_TIMEOUT_MS).toBe(expected);
});

it.each([undefined, "", " \t ", "oops", "500ms", "1.5", "1e3", "0x10", "0", "-1", "2147483648"])(
  "uses the default Cap solve timeout for %j",
  async (value) => {
    vi.stubEnv("IAM_SSO_WEB_CAP_TIMEOUT_MS", value);

    const { CAP_TIMEOUT_MS } = await import("../config");

    expect(CAP_TIMEOUT_MS).toBe(10_000);
  },
);

it.each([
  { input: "unset", value: undefined },
  { input: "empty", value: "" },
  { input: "whitespace-only", value: " \t " },
])("uses default branding, SSO and Cap settings for $input overrides", async ({ value }) => {
  vi.stubEnv("IAM_SSO_WEB_APP_TITLE", value);
  vi.stubEnv("IAM_SSO_WEB_BRAND_NAME", value);
  vi.stubEnv("IAM_SSO_WEB_BRAND_SUBTITLE", value);
  vi.stubEnv("IAM_SSO_WEB_API_PREFIX", undefined);
  vi.stubEnv("IAM_SSO_WEB_CLIENT_CODE", value);
  vi.stubEnv("IAM_SSO_WEB_SSO_AUTHORIZE_URL", value);
  vi.stubEnv("IAM_SSO_WEB_WELL_KNOWN_URL", value);
  vi.stubEnv("IAM_SSO_WEB_CAP_SITE_KEY", value);
  vi.stubEnv("IAM_SSO_WEB_CAP_ENDPOINT", value);
  vi.stubEnv("IAM_SSO_WEB_CAP_WASM_URL", value);
  vi.stubEnv("IAM_SSO_WEB_CAP_PAKO_URL", value);

  const config = await import("../config");

  expect(config).toMatchObject({
    APP_TITLE: "统一身份认证",
    BRAND_NAME: "IAM",
    BRAND_SUBTITLE: "UNIFIED ACCESS",
    SSO_CLIENT_CODE: "iam",
    SSO_AUTHORIZE_URL: "/sso/authorize",
    WELL_KNOWN_URL: "/sso/.well-known/authentication-configuration",
    CAP_SITE_KEY: "iam-sso",
    CAP_API_ENDPOINT: "/api/iam/auth/captcha/cap/iam-sso/",
    CAP_WASM_URL: "/portal/cap/cap_wasm_bg.wasm",
    CAP_PAKO_URL: "/portal/cap/pako_inflate.min.js",
  });
});

it("trims configured branding, SSO and Cap settings and appends a slash to the Cap API endpoint", async () => {
  vi.stubEnv("IAM_SSO_WEB_APP_TITLE", " Example Login ");
  vi.stubEnv("IAM_SSO_WEB_BRAND_NAME", " Example ");
  vi.stubEnv("IAM_SSO_WEB_BRAND_SUBTITLE", " SIGN IN ");
  vi.stubEnv("IAM_SSO_WEB_CLIENT_CODE", " custom-client ");
  vi.stubEnv("IAM_SSO_WEB_SSO_AUTHORIZE_URL", " https://login.example/authorize ");
  vi.stubEnv("IAM_SSO_WEB_WELL_KNOWN_URL", " /custom/discovery ");
  vi.stubEnv("IAM_SSO_WEB_CAP_SITE_KEY", " custom-site ");
  vi.stubEnv("IAM_SSO_WEB_CAP_ENDPOINT", " https://captcha.example/widget ");
  vi.stubEnv("IAM_SSO_WEB_CAP_WASM_URL", " /custom/cap.wasm ");
  vi.stubEnv("IAM_SSO_WEB_CAP_PAKO_URL", " /custom/pako.js ");

  const config = await import("../config");

  expect(config).toMatchObject({
    APP_TITLE: "Example Login",
    BRAND_NAME: "Example",
    BRAND_SUBTITLE: "SIGN IN",
    SSO_CLIENT_CODE: "custom-client",
    SSO_AUTHORIZE_URL: "https://login.example/authorize",
    WELL_KNOWN_URL: "/custom/discovery",
    CAP_SITE_KEY: "custom-site",
    CAP_API_ENDPOINT: "https://captcha.example/widget/",
    CAP_WASM_URL: "/custom/cap.wasm",
    CAP_PAKO_URL: "/custom/pako.js",
  });
});

it.each([
  { value: undefined, prefix: "/api/iam", endpoint: "/api/iam/auth/captcha/cap/custom-site/" },
  { value: "", prefix: "", endpoint: "/auth/captcha/cap/custom-site/" },
  { value: " \t ", prefix: "", endpoint: "/auth/captcha/cap/custom-site/" },
  { value: "/", prefix: "", endpoint: "/auth/captcha/cap/custom-site/" },
  { value: " /custom/api/ ", prefix: "/custom/api", endpoint: "/custom/api/auth/captcha/cap/custom-site/" },
])("normalizes API prefix $value for the default Cap API endpoint", async ({ value, prefix, endpoint }) => {
  vi.stubEnv("IAM_SSO_WEB_API_PREFIX", value);
  vi.stubEnv("IAM_SSO_WEB_CAP_ENDPOINT", " \t ");
  vi.stubEnv("IAM_SSO_WEB_CAP_SITE_KEY", " custom-site ");

  const config = await import("../config");

  expect(config).toMatchObject({ API_PREFIX: prefix, CAP_API_ENDPOINT: endpoint });
});

it.each([
  { input: "unset", value: undefined },
  { input: "empty", value: "" },
  { input: "whitespace-only", value: " \t " },
  { input: "malformed JSON", value: "{" },
  { input: "null", value: "null" },
  { input: "array", value: "[]" },
  { input: "non-origin key", value: '{"https://login.example/portal":[]}' },
  { input: "non-array value", value: '{"https://login.example":{}}' },
  { input: "invalid tip", value: '{"https://login.example":[{"label":42,"url":"https://app.example/"}]}' },
  { input: "non-web URL", value: '{"https://login.example":[{"label":"App","url":"mailto:admin@example.com"}]}' },
])("ignores unsafe-entry tips when the configuration is $input", async ({ value }) => {
  const { parseUnsafeEntryTips } = await import("../config");

  expect(parseUnsafeEntryTips(value)).toEqual({});
});
