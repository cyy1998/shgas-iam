import { AuthErrorCode } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import LoginPage from "@sso/pages/login";
import { replacePortalLocation } from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { loginGuardResult, ok, serviceFailure } from "~sso/test/mocks/auth";
import { server } from "~sso/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

const handle = "a".repeat(43);
const username = "请输入您的工号";

it("holds the form during a guard check and retries only on demand", async () => {
  const pending = Promise.withResolvers<void>();
  const changed = Promise.withResolvers<void>();
  let attempts = 0;
  server.use(
    http.get("*/sso/login-guard", async ({ request }) => {
      if (new URL(request.url).searchParams.get("ssoReturn") !== handle) {
        await changed.promise;
        return serviceFailure(400, CommonErrorCode.BadRequest, "invalid");
      }
      if (++attempts === 1) {
        await pending.promise;
        return new HttpResponse(null, { status: 503 });
      }
      return ok(loginGuardResult());
    }),
  );
  renderSsoApp(`/portal/login?ssoReturn=${handle}`);
  try {
    expect(await screen.findByText("正在检查登录状态…")).toBeVisible();
    expect(screen.queryByPlaceholderText(username)).not.toBeInTheDocument();
  } finally {
    pending.resolve();
  }
  expect(await screen.findByText("统一身份认证服务暂时不可用，请稍后重试")).toBeVisible();
  expect(screen.queryByPlaceholderText(username)).not.toBeInTheDocument();
  vi.useFakeTimers();
  try {
    await act(async () => vi.advanceTimersByTimeAsync(60_000));
    expect(attempts).toBe(1);
  } finally {
    vi.useRealTimers();
  }
  fireEvent.click(screen.getByRole("button", { name: /重\s*试/ }));
  expect(await screen.findByPlaceholderText(username)).toBeEnabled();
  expect(attempts).toBe(2);

  await act(async () => replacePortalLocation(`/login?ssoReturn=${"b".repeat(43)}`));
  try {
    expect(screen.getByText("正在检查登录状态…")).toBeVisible();
    expect(screen.queryByPlaceholderText(username)).not.toBeInTheDocument();
  } finally {
    changed.resolve();
  }
  expect(await screen.findByText("登录请求已失效，请返回应用重新发起登录")).toBeVisible();
  expect(screen.queryByRole("button", { name: /重\s*试/ })).not.toBeInTheDocument();
  expect(screen.queryByPlaceholderText(username)).not.toBeInTheDocument();
});

it.each([
  {
    mode: "PWD",
    label: "密码登录",
    endpoint: "password",
    clientName: "费用报销",
    clientLabel: "费用报销",
    fields: { 请输入您的工号: "zhangsan", 请输入登录密码: "secret" },
  },
  {
    mode: "SMS",
    label: "手机登录",
    endpoint: "mobile",
    clientName: "  ",
    clientLabel: "expense",
    fields: { 请输入手机号: "17721462865", 验证码: "001234" },
  },
])(
  "keeps the reauthentication notice and restores $label after switching to QR",
  async ({ mode, label, endpoint, clientName, clientLabel, fields }) => {
    const pending = Promise.withResolvers<void>();
    const submit = vi.fn(async () => {
      await pending.promise;
      return serviceFailure(400, AuthErrorCode.LoginFailed, "账号或密码错误");
    });
    const startQr = vi.fn(({ request }: { request: Request }) => {
      expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual({ protocol: "oidc", oidcReturn: handle });
      return new HttpResponse(null, { status: 503 });
    });
    server.use(
      http.get("*/oidc/login-guard", () =>
        HttpResponse.json({ decision: "login", clientCode: "expense", clientName, reauth: true }),
      ),
      http.get("*/api/iam/auth/capabilities", () => ok({ wechatQrEnabled: true })),
      http.post(`*/api/iam/auth/login/${endpoint}`, submit),
      http.post("*/api/iam/auth/wechat-qr", startQr),
    );
    renderSsoApp(`/portal/login?oidcReturn=${handle}&loginType=${mode}`);
    const qr = await screen.findByRole("button", { name: "企业微信扫码登录" });
    expect(screen.getByText(clientLabel, { selector: ".client-name" })).toBeVisible();
    const notice = `「${clientLabel}」要求重新验证身份，请选择一种登录方式继续。`;
    expect(screen.getByText(notice)).toBeVisible();
    for (const [placeholder, value] of Object.entries(fields)) {
      fireEvent.change(screen.getByPlaceholderText(placeholder), { target: { value } });
    }
    const tab = () => screen.getByRole("tab", { name: label });
    fireEvent.click(screen.getByRole("button", { name: /安全登录/ }));
    try {
      await waitFor(() => expect(submit).toHaveBeenCalledTimes(1));
      fireEvent.click(qr);
      expect(tab()).toHaveAttribute("aria-selected", "true");
      expect(startQr).not.toHaveBeenCalled();
    } finally {
      pending.resolve();
    }
    const error = within(await screen.findByRole("dialog", { name: "登录失败" }));
    expect(error.getByText("账号或密码错误")).toBeVisible();
    fireEvent.click(error.getByRole("button", { name: /确\s*定|知道了/ }));
    fireEvent.click(qr);
    await waitFor(() => expect(startQr).toHaveBeenCalledOnce());
    expect(screen.getByText(notice)).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "账号登录" }));
    expect(tab()).toHaveAttribute("aria-selected", "true");
  },
);

it("enters unavailable after a ten second guard timeout without showing login", async () => {
  window.history.replaceState({}, "", `/portal/login?ssoReturn=${handle}`);
  vi.useFakeTimers();
  let requestWasAborted = false;
  server.use(
    http.get("*/sso/login-guard", async ({ request }) => {
      request.signal.addEventListener(
        "abort",
        () => {
          requestWasAborted = true;
        },
        { once: true },
      );
      return await new Promise<never>(() => {});
    }),
  );
  try {
    render(<LoginPage />, { withSso: true });

    expect(screen.getByText("正在检查登录状态…")).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    expect(screen.getByText("统一身份认证服务暂时不可用，请稍后重试")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("请输入您的工号")).not.toBeInTheDocument();
    expect(requestWasAborted).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});
