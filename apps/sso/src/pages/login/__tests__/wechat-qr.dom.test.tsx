import { ApiErrorCode } from "@iam/contracts";
import * as navigation from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import { ok } from "~sso/test/mocks/auth";
import { stubEventSource } from "~sso/test/mocks/event-source";
import { server } from "~sso/test/mocks/server";
import { act, fireEvent, screen, waitFor } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

const requestId = "a".repeat(48);
const basePath = "/api/iam/auth/wechat-qr";
const capabilitiesPath = "*/api/iam/auth/capabilities";
const qrSwitch = { name: "企业微信扫码登录" };

async function openWechatSmsBinding() {
  const sources = stubEventSource();
  server.use(
    http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })),
    http.post(`*${basePath}`, () =>
      HttpResponse.json({
        data: {
          decision: "scan",
          requestId,
          expiresAt: Date.now() + 300_000,
          mobileUrl: "https://wecom.example.test/scan",
        },
      }),
    ),
  );
  const params = new URLSearchParams({
    client: "iam-admin",
    redirectUrl: "https://business.example/callback",
    ssoReturn: "b".repeat(43),
  });
  const { user } = renderSsoApp(`/portal/login?${params}`);
  await user.click(await screen.findByRole("button", qrSwitch));
  await waitFor(() => expect(sources).toHaveLength(1));
  const [source] = sources;
  if (!source) throw new Error("Expected a WeCom event stream");
  await act(async () => source.emit({ status: "binding_required" }));
  await user.click(await screen.findByRole("button", { name: "使用短信验证" }));
  await user.type(screen.getByLabelText("IAM 已登记的手机号"), "13800005558");
  return user;
}

it("uses the server cooldown after sending a WeCom binding code", async () => {
  server.use(
    http.post(`*${basePath}/${requestId}/bind/sms/send`, () =>
      HttpResponse.json({ data: { decision: "sent", retryAfterSeconds: 37 } }),
    ),
  );
  const user = await openWechatSmsBinding();
  await user.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: "37 s" })).toBeDisabled();
});

it.each([
  {
    protocol: "custom_sso",
    query: {
      client: "iam-admin",
      redirectUrl: "https://business.example/callback%2Ftenant?keep=a%26b",
      state: "opaque & state",
      ssoReturn: "b".repeat(43),
    },
    resume: "/sso/authorize",
  },
  { protocol: "oidc", query: { oidcReturn: "c".repeat(43) }, resume: "/oidc/resume" },
])("completes WeCom QR and resumes the original $protocol request", async ({ protocol, query, resume }) => {
  const params = new URLSearchParams(Object.entries(query));
  const requests: Request[] = [];
  const sources = stubEventSource();
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(
    http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })),
    http.get("*/oidc/login-guard", () => HttpResponse.json({ decision: "login" })),
    http.post(`*${basePath}`, ({ request }) => {
      requests.push(request);
      return HttpResponse.json({
        data: {
          decision: "scan",
          requestId,
          expiresAt: Date.now() + 300_000,
          mobileUrl: "https://wecom.example.test/scan",
        },
      });
    }),
    http.post(`*${basePath}/${requestId}/complete`, ({ request }) => {
      requests.push(request);
      return HttpResponse.json({ data: { decision: "continue" } });
    }),
  );

  const { user, unmount } = renderSsoApp(`/portal/login?${params}`);
  await user.click(await screen.findByRole("button", qrSwitch));
  await waitFor(() => expect(sources).toHaveLength(1));

  const [source] = sources;
  const expectedQuery = { ...Object.fromEntries(params), protocol };
  expect(source.url.pathname).toBe(`${basePath}/${requestId}/events`);
  expect(Object.fromEntries(source.url.searchParams)).toEqual(expectedQuery);
  expect(source.withCredentials).toBe(false);
  expect(requests).toHaveLength(1);

  await act(async () => source.emit({ status: "confirmed" }));
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  const target = new URL(replace.mock.calls[0][0], window.location.origin);
  expect(target.pathname).toBe(resume);
  expect(Object.fromEntries(target.searchParams)).toEqual(Object.fromEntries(params));
  expect(requests.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([
    ["POST", basePath],
    ["POST", `${basePath}/${requestId}/complete`],
  ]);
  for (const request of requests) {
    expect(Object.fromEntries(new URL(request.url).searchParams)).toEqual(expectedQuery);
    expect(request.credentials).toBe("same-origin");
  }
  unmount();
  expect(source.readyState).toBe(2);
});

it.each([
  { loginType: "PWD", loginEndpoint: "password", fields: { 请输入您的工号: "zhangsan", 请输入登录密码: "secret123" } },
  { loginType: "SMS", loginEndpoint: "mobile", fields: { 请输入手机号: "17721462865", 验证码: "001234" } },
])(
  "keeps $loginType login available while capability discovery is pending and after it fails",
  async ({ loginType, loginEndpoint, fields }) => {
    const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
    const { promise: pending, resolve: release } = Promise.withResolvers<void>();
    const capabilities = vi.fn(async () => {
      await pending;
      return HttpResponse.json({ data: { wechatQrEnabled: true } }, { status: 503 });
    });
    const submit = vi.fn(() => ok({ isMobileSet: true }));
    server.use(
      http.get(capabilitiesPath, capabilities),
      http.get("*/oidc/login-guard", () => HttpResponse.json({ decision: "login" })),
      http.post(`*/api/iam/auth/login/${loginEndpoint}`, submit),
    );
    const oidcReturn = "c".repeat(43);
    const { user } = renderSsoApp(`/portal/login?oidcReturn=${oidcReturn}&loginType=${loginType}`);

    try {
      await waitFor(() => expect(capabilities).toHaveBeenCalledTimes(1));
      for (const [placeholder, value] of Object.entries(fields)) {
        fireEvent.change(await screen.findByPlaceholderText(placeholder), { target: { value } });
      }
      expect(screen.queryByRole("button", qrSwitch)).not.toBeInTheDocument();
    } finally {
      await act(async () => release());
    }

    await user.click(screen.getByRole("button", { name: /安全登录/ }));
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/oidc/resume?oidcReturn=${oidcReturn}`));
    expect(submit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", qrSwitch)).not.toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  },
);

it("hides WeCom QR when capabilities enable it but there is no continuation handle", async () => {
  const capabilities = vi.fn(() => ok({ wechatQrEnabled: true }));
  server.use(http.get(capabilitiesPath, capabilities));

  renderSsoApp("/portal/login?client=iam-admin&redirectUrl=https%3A%2F%2Fbusiness.example%2Fcallback");

  expect(await screen.findByPlaceholderText("请输入您的工号")).toBeEnabled();
  expect(capabilities).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", qrSwitch)).not.toBeInTheDocument();
});

it("hides WeCom QR while keeping password login usable when login-guard falls back from 401", async () => {
  server.use(
    http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })),
    http.get("*/sso/login-guard", () => HttpResponse.json({ message: "unauthorized" }, { status: 401 })),
  );
  const params = new URLSearchParams({
    client: "iam-admin",
    redirectUrl: "https://business.example/callback",
    ssoReturn: "b".repeat(43),
  });

  renderSsoApp(`/portal/login?${params}`);

  expect(await screen.findByPlaceholderText("请输入您的工号")).toBeEnabled();
  expect(screen.queryByRole("button", qrSwitch)).not.toBeInTheDocument();
});

it("rejects malformed WeCom codes and submits a six-digit string with leading zeros", async () => {
  const attempts: unknown[] = [];
  server.use(
    http.post(`*${basePath}/${requestId}/bind/sms`, async ({ request }) => {
      attempts.push(await request.json());
      return HttpResponse.json({ data: { decision: "continue" } });
    }),
  );
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  const user = await openWechatSmsBinding();
  const code = screen.getByLabelText("短信验证码", { exact: true });
  const form = code.closest("form");
  if (!form) throw new Error("Expected a WeCom binding form");
  const submit = screen.getByRole("button", { name: "验证并绑定企业微信" });

  fireEvent.change(code, { target: { value: "4567" } });
  fireEvent.submit(form);
  expect(await screen.findByText("请输入 6 位短信验证码")).toBeVisible();
  expect(attempts).toEqual([]);
  expect(code).toHaveAttribute("maxlength", "6");
  expect(code).toHaveAttribute("inputmode", "numeric");
  expect(code).toHaveAttribute("autocomplete", "one-time-code");

  await user.clear(code);
  await user.type(code, "004567");
  await user.click(submit);
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(attempts).toEqual([{ phoneNumber: "13800005558", code: "004567" }]);
});

it.each([
  [ApiErrorCode.SmsHourlyLimit, "3599", "该手机号一小时内发送次数已达上限，请稍后重试"],
  [ApiErrorCode.SmsDailyLimit, "86399", "该手机号一天内发送次数已达上限，请稍后重试"],
] as const)("shows the server wait for %s during WeCom binding", async (code, wait, message) => {
  server.use(
    http.post(`*${basePath}/${requestId}/bind/sms/send`, () =>
      HttpResponse.json({ code, message }, { status: 429, headers: { "Retry-After": wait } }),
    ),
  );
  const user = await openWechatSmsBinding();
  await user.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("alert")).toHaveTextContent(message);
  expect(screen.getByRole("button", { name: `${wait} s` })).toBeDisabled();
});
