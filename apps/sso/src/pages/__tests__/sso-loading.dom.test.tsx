import { LoginPageGuardDecision } from "@iam/contracts";
import LoginPage from "@sso/pages/login";
import UserInfoPage from "@sso/pages/user-info";
import * as navigation from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loginGuardResult, ok } from "~sso/test/mocks/auth";
import { currentUserInfo } from "~sso/test/mocks/fixtures";
import { server } from "~sso/test/mocks/server";
import { fireEvent, render, screen, waitFor } from "~sso/test/render";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();

describe("SSO loading and recovery", () => {
  beforeEach(() => {
    window.history.replaceState({}, "", "/portal/userInfo");
  });

  afterEach(() => vi.restoreAllMocks());

  it.each(["network", "unavailable", "invalid-json", "invalid-wire"])(
    "shows a failed user info request and recovers only after retry: %s",
    async (failure) => {
      let requests = 0;
      server.use(
        http.get("*/api/iam/sso/user-info", () => {
          requests += 1;
          if (requests > 1) return HttpResponse.json({ code: 200, data: currentUserInfo });
          if (failure === "network") return HttpResponse.error();
          if (failure === "invalid-json") return new HttpResponse("invalid json", { status: 200 });
          if (failure === "invalid-wire")
            return HttpResponse.json({ code: 200, data: { ...currentUserInfo, version: 3 } });
          return HttpResponse.json({ code: 503, message: "暂时不可用" }, { status: 503 });
        }),
      );

      render(<UserInfoPage />, { withSso: true });

      expect(await screen.findByRole("alert")).toHaveTextContent("个人信息加载失败");
      expect(screen.queryByRole("button", { name: /保存设置/ })).not.toBeInTheDocument();
      expect(requests).toBe(1);
      fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }));
      await screen.findByRole("button", { name: /保存设置/ });
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByText("zhangsan")).toBeInTheDocument();
      expect(requests).toBe(2);
    },
  );

  it.each([
    { path: "/sso", parameter: "ssoReturn" },
    { path: "/oidc", parameter: "oidcReturn" },
  ])("continues $path independently of failed authentication discovery", async ({ path, parameter }) => {
    const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
    const handle = "a".repeat(43);
    const discovery = vi.fn(() => new HttpResponse(null, { status: 503 }));
    const result = loginGuardResult(LoginPageGuardDecision.Continue);
    server.use(
      http.get("*/sso/.well-known/authentication-configuration", discovery),
      http.get(`*${path}/login-guard`, () => (path === "/sso" ? ok(result) : HttpResponse.json(result))),
    );

    window.history.replaceState({}, "", `/portal/login?${parameter}=${handle}`);
    render(<LoginPage />, { withSso: true });

    await waitFor(() => expect(replace).toHaveBeenCalledWith(`${path}/resume?${parameter}=${handle}`));
    expect(discovery).toHaveBeenCalledOnce();
    expect(screen.queryByPlaceholderText("请输入您的工号")).not.toBeInTheDocument();
  });

  it("keeps Custom SSO password login available while discovery is pending", async () => {
    const { promise: pending, resolve: release } = Promise.withResolvers<void>();
    const discovery = vi.fn(async () => {
      await pending;
      return new HttpResponse(null, { status: 503 });
    });
    server.use(http.get("*/sso/.well-known/authentication-configuration", discovery));

    window.history.replaceState({}, "", `/portal/login?ssoReturn=${"a".repeat(43)}`);
    render(<LoginPage />, { withSso: true });

    try {
      expect(await screen.findByPlaceholderText("请输入您的工号")).toBeEnabled();
      expect(discovery).toHaveBeenCalledOnce();
    } finally {
      release();
    }
  });
});
