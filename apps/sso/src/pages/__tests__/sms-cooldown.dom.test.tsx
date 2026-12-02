import { ApiErrorCode } from "@iam/contracts";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import LoginPage from "@sso/pages/login";
import ResetPasswordPage from "@sso/pages/reset-password";
import UserInfoPage from "@sso/pages/user-info";
import { message } from "antd";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { server } from "~sso/test/mocks/server";
import { fireEvent, render, screen, waitFor } from "~sso/test/render";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();

let showError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  showError = vi.spyOn(message, "error").mockImplementation((() => undefined) as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

type Page = "login" | "resetPassword" | "bindPhone";

async function openPage(page: Page) {
  if (page === "login") {
    window.history.pushState({}, "", "/portal/login?client=iam&redirectUrl=http%3A%2F%2Fexample.test");
    const view = render(<LoginPage />, { withSso: true });
    fireEvent.click(await screen.findByRole("tab", { name: "手机登录" }));
    fireEvent.change(screen.getByPlaceholderText("请输入手机号"), {
      target: { value: "13800000000" },
    });
    return view;
  }
  if (page === "resetPassword") {
    window.history.pushState({}, "", "/portal/reset-password?username=zhangsan");
    const view = render(<ResetPasswordPage />);
    fireEvent.click(screen.getByRole("button", { name: /下一步/ }));
    await screen.findByRole("button", { name: "获取验证码" });
    return view;
  }
  const view = render(<UserInfoPage />, { withSso: true });
  fireEvent.click(await screen.findByRole("tab", { name: /绑定手机号/ }));
  fireEvent.change(screen.getByPlaceholderText("请输入手机号"), {
    target: { value: "13800000000" },
  });
  return view;
}

it.each(
  (["login", "resetPassword", "bindPhone"] as const).flatMap((page) => [
    { page, code: ApiErrorCode.SmsCooldown, status: 429 },
    { page, code: ApiErrorCode.SmsSendFailed, status: 500 },
  ]),
)("$page restores remaining time for $code", async ({ page, code, status }) => {
  let attempts = 0;
  server.use(
    http.post("*/api/iam/auth/sms/send", () => {
      attempts += 1;
      return HttpResponse.json(
        { code, message: "发送失败，请稍后重试", data: null },
        {
          status,
          headers: { "Retry-After": "37" },
        },
      );
    }),
  );
  await openPage(page);
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  const waiting = await screen.findByRole("button", { name: /37/ });
  expect(waiting).toBeDisabled();
  fireEvent.click(waiting);
  expect(attempts).toBe(1);
});
it.each([
  [ApiErrorCode.SmsSendFailed, 500, "50"],
  [ApiErrorCode.SmsCooldown, 429, "25"],
] as const)("login shows remaining time after %s and restores it after remount", async (code, status, delay) => {
  server.use(
    http.post("*/api/iam/auth/sms/send", () =>
      HttpResponse.json({ code, message: "请稍后重试", data: null }, { status, headers: { "Retry-After": delay } }),
    ),
  );
  const view = await openPage("login");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: `${delay} s` })).toBeDisabled();
  view.unmount();
  await openPage("login");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: `${delay} s` })).toBeDisabled();
});

it.each([
  [ApiErrorCode.SmsUnavailable, 503],
  ["GATEWAY_LIMIT", 429],
] as const)("does not invent a phone countdown for %s", async (code, status) => {
  server.use(
    http.post("*/api/iam/auth/sms/send", () =>
      HttpResponse.json({ code, message: "暂时不可用", data: null }, { status, headers: { "Retry-After": "30" } }),
    ),
  );
  await openPage("login");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  await waitFor(() => expect(showError).toHaveBeenCalledWith("暂时不可用"));
  expect(screen.getByRole("button", { name: "获取验证码" })).toBeEnabled();
});

it.each([
  [ApiErrorCode.SmsHourlyLimit, "3599", "一小时内发送次数已达上限"],
  [ApiErrorCode.SmsDailyLimit, "86399", "一天内发送次数已达上限"],
  [ApiErrorCode.SmsSendRateLimited, "22", "当前网络发码请求过于频繁，请稍后重试"],
] as const)("shows the wait and feedback supplied for %s", async (code, delay, feedback) => {
  server.use(
    http.post("*/api/iam/auth/sms/send", () =>
      HttpResponse.json({ code, message: feedback, data: null }, { status: 429, headers: { "Retry-After": delay } }),
    ),
  );
  await openPage("login");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: `${delay} s` })).toBeDisabled();
  expect(showError).toHaveBeenCalledWith(feedback);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + (Number(delay) + 1) * 1000);
  expect(await screen.findByRole("button", { name: "获取验证码" }, { timeout: 2000 })).toBeEnabled();
});

it("supports a six-digit numeric OTP and preserves its leading zeros", () => {
  render(<VerificationCodeInput format="sms-otp" buttonText="获取验证码" onSendCode={vi.fn()} />);
  const input = screen.getByRole("textbox");
  expect(input).toHaveAttribute("maxlength", "6");
  expect(input).toHaveAttribute("inputmode", "numeric");
  expect(input).toHaveAttribute("autocomplete", "one-time-code");
  fireEvent.change(input, { target: { value: "04x217" } });
  expect(input).toBeInvalid();
  fireEvent.change(input, { target: { value: "004217" } });
  expect(input).toBeValid();
  expect(input).toHaveValue("004217");
});
