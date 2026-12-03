import { LoginPageGuardDecision } from "@iam/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";

describe("login page guard service", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("keeps the Custom SSO protocol route outside the REST API prefix", async () => {
    vi.stubEnv("IAM_SSO_WEB_API_PREFIX", "/api/iam");
    vi.resetModules();
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(
        JSON.stringify({
          code: 200,
          data: { decision: LoginPageGuardDecision.Login, wechatQr: true },
          message: "success",
        }),
        {
          headers: { "content-type": "application/json" },
          status: 200,
        },
      ),
    );
    const { checkCustomSsoLoginPageGuard } = await import("@sso/services/login-page-guard");

    const outcome = await checkCustomSsoLoginPageGuard({
      client: "iam-admin",
      redirectUrl: "http://localhost:30080/iam-admin/",
    });

    expect(outcome).toBe("login");
    const requestUrl = fetchMock.mock.calls[0]?.[0];
    expect(new URL(String(requestUrl), "http://localhost").pathname).toBe("/sso/login-guard");
  });

  it("returns only the OIDC guard decision when a legacy WeCom QR field is present", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({ decision: LoginPageGuardDecision.Login, wechatQr: true }),
    );
    const { checkOidcLoginPageGuard } = await import("@sso/services/login-page-guard");

    const outcome = await checkOidcLoginPageGuard("a".repeat(43));

    expect(outcome).toBe("login");
  });
});
