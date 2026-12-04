import UserInfoPage from "@sso/pages/user-info";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { currentUserInfo } from "~sso/test/mocks/fixtures";
import { server } from "~sso/test/mocks/server";
import { fireEvent, render, screen } from "~sso/test/render";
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
});
