import { LoginPageGuardDecision } from "@iam/contracts-auth";
import { checkLoginPageGuard } from "@sso/services/login-page-guard";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loginGuardResult } from "~sso/test/mocks/auth";

const handle = "a".repeat(43);

describe("login page guard service", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([
    {
      protocol: "custom_sso",
      path: `/sso/login-guard?ssoReturn=${handle}`,
      wrap: (data: unknown) => ({ code: 200, message: "OK", data }),
    },
    { protocol: "oidc", path: `/oidc/login-guard?oidcReturn=${handle}`, wrap: (result: unknown) => result },
  ] as const)(
    "sends only the $protocol handle and reads the application from the guard",
    async ({ protocol, path, wrap }) => {
      const { decision, ...application } = loginGuardResult();
      const fetch = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(
          Response.json(wrap({ ...application, decision, wechatQr: true, reauth: protocol === "oidc" || undefined })),
        );
      const signal = new AbortController().signal;

      expect(await checkLoginPageGuard({ protocol, handle }, signal)).toEqual({
        status: "login",
        verified: true,
        application,
        reauth: protocol === "oidc",
      });
      expect(fetch).toHaveBeenCalledExactlyOnceWith(path, { credentials: "include", signal });
    },
  );

  it.each([
    [401, { status: "login", verified: false, application: null, reauth: false }],
    [400, { status: "invalid_request" }],
    [403, { status: "invalid_request" }],
    [503, { status: "unavailable" }],
  ])("maps HTTP %s before parsing the body", async (status, expected) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response(null, { status }));
    expect(await checkLoginPageGuard({ protocol: "custom_sso", handle })).toEqual(expected);
  });

  it.each([
    { decision: LoginPageGuardDecision.Login, clientCode: "iam" },
    { decision: LoginPageGuardDecision.Continue, clientCode: 1, clientName: "IAM" },
    { decision: "unknown", clientCode: "iam", clientName: "IAM" },
  ])("reports unavailable on an invalid guard result", async (body) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(Response.json(body));
    expect(await checkLoginPageGuard({ protocol: "oidc", handle })).toEqual({ status: "unavailable" });
  });

  it("reports unavailable on network failure", async () => {
    vi.spyOn(globalThis, "fetch").mockRejectedValue(new TypeError("offline"));
    expect(await checkLoginPageGuard({ protocol: "oidc", handle })).toEqual({ status: "unavailable" });
  });
});
