import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveSafeMaintenanceRetryTarget, resolveSafeSameOriginRedirect } from "../redirect-url";

const origin = "https://iam.example";

describe("safe browser navigation", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    null,
    undefined,
    "",
    " ",
    "javascript:alert(1)",
    "JAVASCRIPT:alert(1)",
    "data:text/html,test",
    "vbscript:msgbox(1)",
    "//evil.example/",
    "/\\evil.example/",
    "/x/..//evil.example/",
    "https:\\iam.example",
    "https://user:pass@iam.example/",
    "https://@iam.example/",
    "https://iam.example/\r\n",
    "https://iam.example/\u007f",
    "https://[",
    "https:iam.example",
    "portal/home",
  ])("rejects malformed or unsafe navigation %s", (raw) => {
    expect(resolveSafeSameOriginRedirect(raw, origin)).toBeNull();
    expect(resolveSafeMaintenanceRetryTarget(raw, "app", origin)).toBeNull();
  });

  it.each(["/portal/home", "HTTPS://IAM.EXAMPLE:443/portal/home", "/portal/../portal/home"])(
    "normalizes same-origin navigation %s",
    (raw) => {
      const expected = "https://iam.example/portal/home";
      expect(resolveSafeSameOriginRedirect(raw, origin)).toBe(expected);
      expect(resolveSafeMaintenanceRetryTarget(raw, undefined, origin)).toBe(expected);
    },
  );

  it.each([undefined, null, "", "  ", "app\u0000", "app\u007f", "x".repeat(65), "\uD800"])(
    "requires a valid Client code to retry a cross-origin URL",
    (client) => {
      expect(resolveSafeSameOriginRedirect("https://evil.example/path", origin)).toBeNull();
      expect(resolveSafeMaintenanceRetryTarget("https://evil.example/path", client, origin)).toBeNull();
    },
  );

  it("routes a cross-origin target through authorization and encodes an opaque Client code", () => {
    expect(
      resolveSafeMaintenanceRetryTarget("HTTPS://BUSINESS.EXAMPLE:443/path?a=1&b=2#done", "业务/app & client", origin),
    ).toBe(
      "/sso/authorize?client=%E4%B8%9A%E5%8A%A1%2Fapp%20%26%20client&redirectUrl=https%3A%2F%2Fbusiness.example%2Fpath%3Fa%3D1%26b%3D2%23done",
    );
  });

  it("routes cross-origin maintenance retries to the configured authorize endpoint", async () => {
    vi.stubEnv("IAM_SSO_WEB_SSO_AUTHORIZE_URL", "https://login.example/custom/authorize");
    vi.resetModules();
    const { resolveSafeMaintenanceRetryTarget: resolveRetryTarget } = await import("../redirect-url");

    expect(resolveRetryTarget("https://business.example/path", "app", origin)).toBe(
      "https://login.example/custom/authorize?client=app&redirectUrl=https%3A%2F%2Fbusiness.example%2Fpath",
    );
  });
});
