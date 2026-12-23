import { AuthErrorCode } from "@iam/contracts-auth";
import { VerificationCodeInput } from "@sso/components/VerificationCodeInput";
import LoginPage from "@sso/pages/login";
import ResetPasswordPage from "@sso/pages/reset-password";
import UserInfoPage from "@sso/pages/user-info";
import { message } from "antd";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ok } from "~sso/test/mocks/auth";
import { server } from "~sso/test/mocks/server";
import { act, fireEvent, render, screen, waitFor } from "~sso/test/render";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();

let showError: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  showError = vi.spyOn(message, "error").mockImplementation((() => undefined) as never);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

type Page = "login" | "resetPassword" | "bmn" | "accountMobile";

function smsPath(page: Page) {
  return page === "bmn" || page === "accountMobile"
    ? "*/api/iam/auth/account/mobile/send-code"
    : "*/api/iam/auth/sms/send";
}

async function openPage(page: Page) {
  if (page === "login" || page === "bmn") {
    window.history.pushState({}, "", `/portal/login?ssoReturn=${"a".repeat(43)}`);
    const view = render(<LoginPage />);
    if (page === "bmn") {
      server.use(
        http.post("*/api/iam/auth/login/password", () =>
          ok({ token: "session", isMobileSet: false, nextStep: "suggest_mobile_binding" }),
        ),
      );
      fireEvent.change(await screen.findByPlaceholderText("请输入您的工号"), { target: { value: "zhangsan" } });
      fireEvent.change(screen.getByPlaceholderText("请输入登录密码"), { target: { value: "secret123" } });
      fireEvent.click(screen.getByRole("button", { name: /安全登录/ }));
    } else {
      fireEvent.click(await screen.findByRole("tab", { name: "手机登录" }));
    }
    fireEvent.change(await screen.findByPlaceholderText("请输入手机号"), {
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
  const view = render(<UserInfoPage />);
  fireEvent.click(await screen.findByRole("tab", { name: /绑定手机号/ }));
  fireEvent.change(screen.getByPlaceholderText("请输入手机号"), {
    target: { value: "13800000000" },
  });
  return view;
}

it.each([
  ["login", AuthErrorCode.SmsSendFailed, 500],
  ["login", AuthErrorCode.SmsCooldown, 429],
  ...(["resetPassword", "bmn", "accountMobile"] as const).flatMap((page) => [
    [page, AuthErrorCode.SmsSendFailed, 500] as const,
    [page, AuthErrorCode.SmsCooldown, 429] as const,
  ]),
] as const)("%s restores the server cooldown after %s", async (page, code, status) => {
  const send = vi.fn(() =>
    HttpResponse.json({ code, message: "请稍候", data: null }, { status, headers: { "Retry-After": "37" } }),
  );
  server.use(http.post(smsPath(page), send));
  const submit = () => fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  const view = await openPage(page);
  submit();
  const waiting = await screen.findByRole("button", { name: /37/ });
  expect(waiting).toBeDisabled();
  fireEvent.click(waiting);
  expect(send).toHaveBeenCalledOnce();
  if (page === "login") {
    view.unmount();
    await openPage(page);
    submit();
    expect(await screen.findByRole("button", { name: "37 s" })).toBeDisabled();
  }
});

it("uses the server cooldown after an accepted public login send", async () => {
  await openPage("login");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: "37 s" })).toBeDisabled();
});

it.each([
  [AuthErrorCode.SmsUnavailable, 503],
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
  {
    page: "login" as const,
    code: AuthErrorCode.SmsSendRateLimited,
    delay: "22",
    feedback: "当前网络发码请求过于频繁，请稍后重试",
  },
  ...(["login", "bmn", "accountMobile"] as const).flatMap((page) => [
    { page, code: AuthErrorCode.SmsHourlyLimit, delay: "3599", feedback: "一小时内发送次数已达上限" },
    { page, code: AuthErrorCode.SmsDailyLimit, delay: "86399", feedback: "一天内发送次数已达上限" },
  ]),
])("$page shows the wait and feedback supplied for $code", async ({ page, code, delay, feedback }) => {
  server.use(
    http.post(smsPath(page), () =>
      HttpResponse.json({ code, message: feedback, data: null }, { status: 429, headers: { "Retry-After": delay } }),
    ),
  );
  await openPage(page);
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: `${delay} s` })).toBeDisabled();
  expect(showError).toHaveBeenCalledWith(feedback);
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + (Number(delay) + 1) * 1000);
  act(() => vi.advanceTimersByTime(1000));
  expect(screen.getByRole("button", { name: "获取验证码" })).toBeEnabled();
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
