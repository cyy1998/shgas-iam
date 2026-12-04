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
      ssoReturn: "b".repeat(43),
    },
    resume: "/sso/resume",
  },
  { protocol: "oidc", query: { oidcReturn: "c".repeat(43) }, resume: "/oidc/resume" },
])("completes WeCom QR and resumes the original $protocol request", async ({ protocol, query, resume }) => {
  const params = new URLSearchParams(Object.entries(query));
  const requests: Request[] = [];
  const sources = stubEventSource();
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(
    http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })),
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
    server.use(http.get(capabilitiesPath, capabilities), http.post(`*/api/iam/auth/login/${loginEndpoint}`, submit));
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

it("hides WeCom QR while keeping password login usable when login-guard falls back from 401", async () => {
  server.use(
    http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })),
    http.get("*/sso/login-guard", () => HttpResponse.json({ message: "unauthorized" }, { status: 401 })),
  );
  const params = new URLSearchParams({
    ssoReturn: "b".repeat(43),
  });

  renderSsoApp(`/portal/login?${params}`);

  expect(await screen.findByPlaceholderText("请输入您的工号")).toBeEnabled();
  expect(screen.getByText("统一身份认证", { selector: ".client-name" })).toBeVisible();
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

const login = `/portal/login?ssoReturn=${"b".repeat(43)}`;
const resumed = `/sso/resume?ssoReturn=${"b".repeat(43)}`;

function scan(id = requestId) {
  return ok({
    decision: "scan",
    requestId: id,
    expiresAt: Date.now() + 300_000,
    mobileUrl: `https://wecom.example.test/scan/${id}`,
  });
}

async function startQr() {
  const sources = stubEventSource();
  server.use(http.get(capabilitiesPath, () => ok({ wechatQrEnabled: true })));
  const view = renderSsoApp(login);
  fireEvent.click(await screen.findByRole("button", qrSwitch));
  return { ...view, sources };
}

it("retries a failed QR start, replaces a restarted stream, and completes a consumed scan once", async () => {
  const nextId = "e".repeat(48);
  const start = vi
    .fn()
    .mockReturnValueOnce(new HttpResponse(null, { status: 503 }))
    .mockImplementationOnce(() => scan())
    .mockImplementationOnce(() => scan(nextId));
  const complete = vi.fn(() => ok({ decision: "continue" }));
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(http.post(`*${basePath}`, start), http.post(`*${basePath}/${nextId}/complete`, complete));
  const { sources } = await startQr();

  expect(await screen.findByText("无法生成二维码，请重试")).toBeVisible();
  expect(sources).toHaveLength(0);
  const retry = screen.getByRole("button", { name: "重新生成二维码" });
  fireEvent.click(retry);
  const first = await screen.findByRole("link", { name: "企业微信扫码链接" });
  expect(first).toHaveAttribute("href", `https://wecom.example.test/scan/${requestId}`);
  const [source] = sources;
  await act(async () => source.emit({ status: "unrecognized" }));
  expect(first).toBeVisible();
  await act(async () => source.emit({ status: "restart" }));
  expect(screen.getByRole("status")).toHaveTextContent("请重新扫码");
  expect(first).not.toBeInTheDocument();
  expect(source.readyState).toBe(2);

  fireEvent.click(retry);
  await waitFor(() => expect(sources).toHaveLength(2));
  await act(async () => {
    source.emit({ status: "confirmed" });
    sources[1].emit({ status: "consumed" });
    sources[1].emit({ status: "consumed" });
  });
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(resumed));
  expect(sources[1].readyState).toBe(2);
  expect(complete).toHaveBeenCalledTimes(1);
  expect(start).toHaveBeenCalledTimes(3);
});

it("requires explicit retry after a completion rejection and prompts for a fresh QR when instructed", async () => {
  const complete = vi
    .fn()
    .mockReturnValueOnce(HttpResponse.json({}, { status: 503 }))
    .mockImplementationOnce(() => ok({ decision: "restart" }));
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(
    http.post(`*${basePath}`, () => scan()),
    http.post(`*${basePath}/${requestId}/complete`, complete),
  );
  const { sources } = await startQr();
  await waitFor(() => expect(sources).toHaveLength(1));

  await act(async () => sources[0].emit({ status: "confirmed" }));
  const retry = await screen.findByRole("button", { name: "重试登录" });
  await act(async () => sources[0].emit({ status: "confirmed" }));
  expect(complete).toHaveBeenCalledTimes(1);
  fireEvent.click(retry);
  expect(await screen.findByText("请重新扫码")).toBeVisible();
  expect(complete).toHaveBeenCalledTimes(2);
  expect(replace).not.toHaveBeenCalled();
});

it("resumes an existing QR session without opening an event stream", async () => {
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(http.post(`*${basePath}`, () => ok({ decision: "continue" })));
  const { sources } = await startQr();
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(resumed));
  expect(sources).toHaveLength(0);
});

it("recovers an uncertain password binding through completion without repeating the binding", async () => {
  const bind = vi.fn(async ({ request }: { request: Request }) => {
    const { credential }: { credential: string } = await request.json();
    expect(credential).toBeTruthy();
    return HttpResponse.error();
  });
  const complete = vi.fn(() => ok({ decision: "continue" }));
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(
    http.post(`*${basePath}`, () => scan()),
    http.post(`*${basePath}/${requestId}/bind/password`, bind),
    http.post(`*${basePath}/${requestId}/complete`, complete),
  );
  const { sources } = await startQr();
  await waitFor(() => expect(sources).toHaveLength(1));
  await act(async () => sources[0].emit({ status: "binding_required" }));
  fireEvent.change(screen.getByLabelText("工号 / 账号"), { target: { value: "zhangsan" } });
  fireEvent.change(screen.getByLabelText("登录密码"), { target: { value: "secret123" } });
  fireEvent.click(screen.getByRole("button", { name: "验证并绑定企业微信" }));
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(resumed));
  expect(bind).toHaveBeenCalledTimes(1);
  expect(complete).toHaveBeenCalledTimes(1);
});

it("checks a lost completion response once and keeps a pending scan on the same page", async () => {
  const complete = vi
    .fn()
    .mockImplementationOnce(() => HttpResponse.error())
    .mockImplementationOnce(() => ok({ decision: "pending" }));
  const replace = vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
  server.use(
    http.post(`*${basePath}`, () => scan()),
    http.post(`*${basePath}/${requestId}/complete`, complete),
  );
  const { sources } = await startQr();
  await waitFor(() => expect(sources).toHaveLength(1));
  await act(async () => sources[0].emit({ status: "confirmed" }));
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("手机已确认"));
  await act(async () => sources[0].emit({ status: "consumed" }));
  expect(sources[0].readyState).toBe(2);
  expect(complete).toHaveBeenCalledTimes(2);
  expect(replace).not.toHaveBeenCalled();
});
