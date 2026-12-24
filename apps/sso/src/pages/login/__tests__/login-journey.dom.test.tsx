import { AuthErrorCode, IMAGE_CAPTCHA_PROOF_HEADER, LoginPageGuardDecision } from "@iam/contracts-auth";
import { decryptLoginCredential } from "@iam/contracts-auth/login-credential";
import { ClientStatus, CommonErrorCode } from "@iam/contracts-core";
import * as navigation from "@sso/utils/navigation";
import { HttpResponse, http } from "msw";
import { expect, it, vi } from "vitest";
import {
  loginGuardResult,
  mockImageCaptchaFallback,
  mockLoginGuard,
  ok,
  requireImageCaptcha,
  serviceFailure,
} from "~sso/test/mocks/auth";
import "~sso/test/mocks/cap-widget";
import { loginCredentialKey, loginCredentialPrivateKeys } from "~sso/test/mocks/fixtures";
import { server } from "~sso/test/mocks/server";
import { act, fireEvent, screen, waitFor, within } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

const ssoReturn = "a".repeat(43);
const loginPath = `/portal/login?ssoReturn=${ssoReturn}`;
const customResume = `/sso/resume?ssoReturn=${ssoReturn}`;
const usernamePlaceholder = "请输入您的工号";
const passwordPlaceholder = "请输入登录密码";

function observeContinuation() {
  return vi.spyOn(navigation, "replaceBrowserLocation").mockImplementation(() => {});
}

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

async function submitPassword() {
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), "secret123");
  fireEvent.click(screen.getByRole("button", { name: /安全登录/ }));
}

const suggestBinding = http.post("*/api/iam/auth/login/password", () => ok({ nextStep: "suggest_mobile_binding" }));

it.each([false, true])("continues the original login after the mobile binding step (skip=%s)", async (skip) => {
  const replace = observeContinuation();
  const phoneNumber = "13900000001";
  const sends: unknown[] = [];
  const writes: unknown[] = [];
  server.use(
    suggestBinding,
    http.post("*/api/iam/auth/account/mobile/send-code", async ({ request }) => {
      expect(request.headers.get("Client")).toBe("iam");
      sends.push(await request.json());
      return ok({ retryAfterSeconds: 42 });
    }),
    http.post("*/api/iam/auth/account/mobile", async ({ request }) => {
      expect(request.headers.get("Client")).toBe("iam");
      writes.push(await request.json());
      return ok(true);
    }),
  );
  renderSsoApp(loginPath);
  await submitPassword();
  const skipButton = await screen.findByRole("button", { name: "跳过" });
  expect(replace).not.toHaveBeenCalled();
  expect(screen.queryByRole("tab", { name: "手机登录" })).not.toBeInTheDocument();
  if (skip) {
    fireEvent.click(skipButton);
  } else {
    fill(screen.getByPlaceholderText("请输入手机号"), ` ${phoneNumber} `);
    fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
    expect(await screen.findByRole("button", { name: "42 s" })).toBeDisabled();
    const code = screen.getByPlaceholderText("验证码");
    expect(code).toHaveAttribute("autocomplete", "one-time-code");
    fill(code, "004217");
    fireEvent.click(screen.getByRole("button", { name: /绑定手机号/ }));
  }
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(sends).toEqual(skip ? [] : [{ phoneNumber }]);
  expect(writes).toEqual(skip ? [] : [{ phoneNumber, code: "004217" }]);
});

it("keeps login and binding SMS cooldowns separate", async () => {
  const sends: unknown[] = [];
  server.use(
    suggestBinding,
    http.post("*/api/iam/auth/sms/send", async ({ request }) => {
      sends.push(await request.json());
      return ok({ retryAfterSeconds: 37 });
    }),
  );
  renderSsoApp(`${loginPath}&loginType=SMS`);
  const phoneNumber = "13900000001";
  const phone = await screen.findByPlaceholderText("请输入手机号");
  fill(phone, "12000000000");
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByText("请填写正确的手机号")).toBeVisible();
  expect(sends).toEqual([]);
  fill(phone, ` ${phoneNumber} `);
  fireEvent.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: "37 s" })).toBeDisabled();
  expect(sends).toEqual([{ phoneNumber, usage: "login" }]);
  fireEvent.click(screen.getByRole("tab", { name: "密码登录" }));
  await submitPassword();
  await screen.findByRole("button", { name: "跳过" });
  expect(screen.getByRole("button", { name: "获取验证码" })).toBeEnabled();
});

it("drops the phone prompt when another continuation requires reauthentication", async () => {
  const replace = observeContinuation();
  server.use(
    suggestBinding,
    http.get("*/oidc/login-guard", () =>
      HttpResponse.json({ decision: "login", clientCode: "expense", clientName: "费用报销", reauth: true }),
    ),
  );
  renderSsoApp(loginPath);
  await submitPassword();
  expect(await screen.findByRole("button", { name: "跳过" })).toBeVisible();

  await act(async () => navigation.replacePortalLocation(`/login?oidcReturn=${ssoReturn}`));
  expect(await screen.findByPlaceholderText(usernamePlaceholder)).toBeEnabled();
  expect(screen.getByText(/「费用报销」要求重新验证身份/)).toBeVisible();
  expect(screen.queryByRole("button", { name: "跳过" })).not.toBeInTheDocument();
  expect(replace).not.toHaveBeenCalled();
});

it.each(["retry", "skip"])("can %s after a rejected binding during OIDC reauthentication", async (action) => {
  const replace = observeContinuation();
  const oidcReturn = "b".repeat(43);
  const writes: unknown[] = [];
  server.use(
    http.get("*/oidc/login-guard", () => HttpResponse.json({ ...loginGuardResult(), reauth: true })),
    http.get("*/api/iam/auth/capabilities", () => ok({ wechatQrEnabled: true })),
    suggestBinding,
    http.post("*/api/iam/auth/account/mobile", async ({ request }) => {
      writes.push(await request.json());
      return writes.length === 1 ? serviceFailure(400, AuthErrorCode.InvalidVerificationCode, "验证码无效") : ok(null);
    }),
  );
  renderSsoApp(`/portal/login?oidcReturn=${oidcReturn}`);
  const phoneNumber = "13900000001";
  await submitPassword();
  const skip = await screen.findByRole("button", { name: "跳过" });
  expect(screen.queryByText(/要求重新验证身份/)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
  fill(screen.getByPlaceholderText("请输入手机号"), phoneNumber);
  fill(screen.getByPlaceholderText("验证码"), "000001");
  const bind = screen.getByRole("button", { name: /绑定手机号/ });
  fireEvent.click(bind);
  await screen.findByText(/验证码无效，请检查输入/);
  expect(replace).not.toHaveBeenCalled();
  expect(skip).toBeEnabled();
  expect(bind).toBeEnabled();
  fill(screen.getByPlaceholderText("验证码"), "000002");
  const button = action === "skip" ? skip : bind;
  fireEvent.click(button);
  fireEvent.click(button);
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/oidc/resume?oidcReturn=${oidcReturn}`));
  expect(writes).toEqual(
    action === "skip"
      ? [{ phoneNumber, code: "000001" }]
      : [
          { phoneNumber, code: "000001" },
          { phoneNumber, code: "000002" },
        ],
  );
});

it.each(["sso", "oidc"])("checks the %s guard again on reload at the binding prompt", async (protocol) => {
  const replace = observeContinuation();
  const query = `?${protocol}Return=${ssoReturn}`;
  server.use(suggestBinding);
  const view = renderSsoApp(`/portal/login${query}`);
  await submitPassword();
  expect(await screen.findByRole("button", { name: "跳过" })).toBeVisible();
  expect(replace).not.toHaveBeenCalled();

  const guardQueries: string[] = [];
  server.use(
    http.get(`*/${protocol}/login-guard`, ({ request }) => {
      guardQueries.push(new URL(request.url).search);
      const result = loginGuardResult(LoginPageGuardDecision.Continue);
      return protocol === "oidc" ? HttpResponse.json(result) : ok(result);
    }),
  );
  view.unmount();
  renderSsoApp(window.location.pathname + window.location.search);
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/${protocol}/resume${query}`));
  expect(guardQueries).toEqual([query]);
  expect(screen.queryByRole("button", { name: "跳过" })).not.toBeInTheDocument();
});

it.each([
  ["oidc", "password"],
  ["oidc", "mobile"],
  ["sso", "password"],
  ["sso", "mobile"],
])("posts only the current %s handle with %s credentials", async (protocol, method) => {
  const replace = observeContinuation();
  const parameter = `${protocol}Return`;
  const handle = "b".repeat(43);
  const query = `${parameter}=${handle}`;
  const submitted = vi.fn();
  server.use(
    http.post(`*/api/iam/auth/login/${method}`, async ({ request }) => {
      submitted(await request.json());
      return ok({ nextStep: "continue" });
    }),
  );
  renderSsoApp(`/portal/login?${query}&loginType=${method === "mobile" ? "SMS" : "PWD"}`);
  if (method === "password") await submitPassword();
  else {
    fill(await screen.findByPlaceholderText("请输入手机号"), "17721462865");
    fill(screen.getByPlaceholderText("验证码"), "001234");
    fireEvent.click(screen.getByRole("button", { name: /安全登录/ }));
  }
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/${protocol}/resume?${query}`));
  expect(submitted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ [parameter]: handle }));
  expect(submitted.mock.calls[0]?.[0]).not.toHaveProperty(protocol === "oidc" ? "ssoReturn" : "oidcReturn");
});

it("resumes directly after password login with a bound mobile", async () => {
  const replace = observeContinuation();
  renderSsoApp(loginPath);
  await submitPassword();
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(screen.queryByRole("button", { name: "跳过" })).not.toBeInTheDocument();
});

it("rejects a short SMS code and submits a six-digit code with its leading zeros", async () => {
  const replace = observeContinuation();
  const submitted = vi.fn();
  server.use(
    http.post("*/api/iam/auth/login/mobile", async ({ request }) => {
      submitted(await request.json());
      return ok({ nextStep: "continue" });
    }),
  );
  renderSsoApp(`${loginPath}&loginType=SMS`);
  fill(await screen.findByPlaceholderText("请输入手机号"), " 17721462865 ");
  const code = screen.getByPlaceholderText("验证码");
  const submit = screen.getByRole("button", { name: /安全登录/ });
  fill(code, "1234");
  fireEvent.click(submit);
  expect(await screen.findByText("请输入 6 位数字验证码")).toBeVisible();
  expect(submitted).not.toHaveBeenCalled();
  expect(code).toHaveAttribute("autocomplete", "one-time-code");
  expect(code).toHaveAttribute("inputmode", "numeric");
  expect(code).toHaveAttribute("maxlength", "6");
  fill(code, "001234");
  fireEvent.click(submit);
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(submitted).toHaveBeenCalledExactlyOnceWith({ phoneNumber: "17721462865", code: "001234", ssoReturn });
});

it("uses the Custom SSO guard label and resumes after submitting a whitespace-sensitive password", async () => {
  const replace = observeContinuation();
  const password = "  secret 123  ";
  const submitted: string[] = [];
  const getLoginKey = vi.fn(() => ok(loginCredentialKey));
  const discovery = vi.fn(() => new HttpResponse(null, { status: 503 }));
  const clientStatus = vi.fn(() => new HttpResponse(null, { status: 503 }));
  server.use(
    http.get("*/sso/login-guard", () =>
      ok(loginGuardResult(LoginPageGuardDecision.Login, { clientCode: "expense", clientName: "费用报销" })),
    ),
    http.get("*/api/iam/auth/client/status", clientStatus),
    http.get("*/api/iam/auth/login-credential-key", getLoginKey),
    http.get("*/sso/.well-known/authentication-configuration", discovery),
    http.post<never, { credential: string }>("*/api/iam/auth/login/password", async ({ request }) => {
      const body = await request.json();
      expect(body).not.toHaveProperty("oidcReturn");
      submitted.push(decryptLoginCredential(body.credential, loginCredentialPrivateKeys).payload.password);
      return ok({ nextStep: "continue" });
    }),
  );
  const { user } = renderSsoApp(loginPath);
  expect(await screen.findByText("费用报销", { selector: ".client-name" })).toBeVisible();
  fill(screen.getByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), password);
  expect(getLoginKey).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: /安全登录/ }));
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(getLoginKey).toHaveBeenCalledOnce();
  expect(submitted).toEqual([password]);
  expect(clientStatus).not.toHaveBeenCalled();
  expect(discovery).not.toHaveBeenCalled();
});

it.each(["", "BMN"])("continues a verified Custom SSO session with loginType=%s", async (loginType) => {
  const replace = observeContinuation();
  const guard = mockLoginGuard("continue");
  const discovery = vi.fn(() => new HttpResponse(null, { status: 503 }));
  server.use(guard.handler, http.get("*/sso/.well-known/authentication-configuration", discovery));
  renderSsoApp(`${loginPath}&loginType=${loginType}`);

  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(discovery).not.toHaveBeenCalled();
  expect(guard.requests.map(({ search }) => search)).toEqual([`?ssoReturn=${ssoReturn}`]);
  expect(screen.queryByPlaceholderText(usernamePlaceholder)).not.toBeInTheDocument();
  expect(screen.queryByText("您的账号尚未绑定手机号")).not.toBeInTheDocument();
});

it.each([
  ["expense", "费用报销"],
  [".", "单点应用"],
  ["..", "双点应用"],
  ["%2E", "百分号应用"],
])("loads trusted denied-application metadata for %s", async (clientCode, clientName) => {
  const lookups: (string | null)[] = [];
  server.use(
    http.get("*/api/iam/auth/client/status", ({ request }) => {
      lookups.push(new URL(request.url).searchParams.get("clientCode"));
      return ok({ clientCode, clientName, status: ClientStatus.Enable, url: null });
    }),
  );
  renderSsoApp(
    `/portal/application-access-denied?${new URLSearchParams({ client: clientCode, clientName: "ignored" })}`,
  );
  expect(await screen.findByRole("heading", { name: clientName })).toBeVisible();
  expect(screen.getByRole("heading", { name: "无权限访问应用" })).toBeVisible();
  expect(screen.queryByText("ignored")).not.toBeInTheDocument();
  expect(screen.queryByPlaceholderText(usernamePlaceholder)).not.toBeInTheDocument();
  expect(lookups).toEqual([clientCode]);
});

it("uses history replacement for OIDC continuation without mounting the login form", async () => {
  const replace = observeContinuation();
  const oidcReturn = "a".repeat(43);
  const discovery = vi.fn(() => new HttpResponse(null, { status: 503 }));
  const formSelector = `input[placeholder="${usernamePlaceholder}"]`;
  const mountedForm = vi.fn();
  const observer = new MutationObserver((records) => {
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (node instanceof Element && (node.matches(formSelector) || node.querySelector(formSelector))) mountedForm();
      }
    }
  });
  observer.observe(document.body, { childList: true, subtree: true });
  server.use(
    http.get("*/sso/.well-known/authentication-configuration", discovery),
    http.get("*/oidc/login-guard", () => HttpResponse.json(loginGuardResult(LoginPageGuardDecision.Continue))),
    http.get("*/api/iam/auth/capabilities", () => ok({ wechatQrEnabled: true })),
  );
  try {
    renderSsoApp(`/portal/login?oidcReturn=${oidcReturn}`);
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/oidc/resume?oidcReturn=${oidcReturn}`));
    expect(discovery).not.toHaveBeenCalled();
    expect(mountedForm).not.toHaveBeenCalled();
    expect(screen.queryByPlaceholderText(usernamePlaceholder)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "企业微信扫码登录" })).not.toBeInTheDocument();
  } finally {
    observer.disconnect();
  }
});

it("verifies inline image captcha after CAP fails and encrypts a fresh credential for the verified retry", async () => {
  const { handlers, capAttempts } = mockImageCaptchaFallback();
  const attempts: { credential: string; proof: string | null }[] = [];
  server.use(
    ...handlers,
    http.post<never, { credential: string }>("*/api/iam/auth/login/password", async ({ request }) => {
      const { credential } = await request.json();
      const proof = request.headers.get(IMAGE_CAPTCHA_PROOF_HEADER);
      attempts.push({ credential, proof });
      return proof ? serviceFailure(400, AuthErrorCode.LoginFailed, "账号或密码错误") : requireImageCaptcha();
    }),
  );
  renderSsoApp(loginPath);
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  const password = screen.getByPlaceholderText(passwordPlaceholder);
  fill(password, "secret123");
  const submit = screen.getByRole("button", { name: /安全登录/ });
  fireEvent.click(submit);

  const group = await screen.findByRole("group", { name: "图片验证码" });
  const captcha = within(group);
  expect(await captcha.findByAltText("图片验证码")).toBeVisible();
  expect(capAttempts).toEqual([{ method: "POST", action: "passwordLogin" }]);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(submit).toBeDisabled();
  expect(password.compareDocumentPosition(group) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  const answer = captcha.getByLabelText("图片验证码");
  fill(answer, "WRONG");
  fireEvent.keyDown(answer, { key: "Enter" });
  expect(await captcha.findByRole("status")).toHaveTextContent("验证码不正确，请重新输入");
  expect(attempts).toHaveLength(1);

  fill(password, "updated-secret123");
  expect(screen.queryByRole("group", { name: "图片验证码" })).not.toBeInTheDocument();
  expect(attempts).toHaveLength(1);
  await waitFor(() => expect(submit).toBeEnabled());
  const form = password.closest("form");
  if (!form) throw new Error("Expected a password form");
  fireEvent.submit(form);
  const retry = within(await screen.findByRole("group", { name: "图片验证码" }));
  await retry.findByAltText("图片验证码");
  fill(retry.getByLabelText("图片验证码"), "AC9TV3");
  fireEvent.click(retry.getByRole("button", { name: /^验\s*证$/ }));
  expect(await screen.findByRole("dialog", { name: "登录失败" })).toHaveTextContent("账号或密码错误");
  expect(attempts.map(({ proof }) => proof)).toEqual([null, null, "test-proof"]);
  expect(attempts[1]?.credential).toBeTruthy();
  expect(attempts[2]?.credential).toBeTruthy();
  expect(attempts[2]?.credential).not.toBe(attempts[1]?.credential);
});

it("restores query and hash from the first-party callback after password login", async () => {
  const replace = observeContinuation();
  const query = "?tab=%E5%90%AF%E7%94%A8";
  const hash = "#profile";
  const profile = "/portal/userInfo";
  server.use(http.get("*/api/iam/sso/user-info", () => serviceFailure(401, CommonErrorCode.Unauthorized, "未登录")));
  const view = renderSsoApp(profile + query + hash);
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));

  const authorize = new URL(replace.mock.calls[0][0], location.origin);
  expect(authorize.pathname).toBe("/sso/authorize");
  expect(authorize.searchParams.get("client")).toBe("iam");
  const callback = new URL(authorize.searchParams.get("redirectUrl") ?? "");
  expect(callback.href).toBe(location.origin + profile);
  const state = authorize.searchParams.get("state");
  expect(state).toBe(`iam-first-party-navigation:v1:${query}${hash}`);
  view.unmount();
  replace.mockClear();
  const loginView = renderSsoApp(loginPath);
  await submitPassword();
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));

  if (state) callback.searchParams.set("state", state);
  loginView.unmount();
  server.resetHandlers();
  renderSsoApp(callback.href, { restoreCallback: true });
  expect((await screen.findAllByText("张三"))[0]).toBeVisible();
  expect(location.pathname + location.search + location.hash).toBe(profile + query + hash);
});

it("routes the portal index to login and identifies an unsafe entry", async () => {
  renderSsoApp("/portal");
  expect(await screen.findByText("登录地址校验未通过")).toBeVisible();
  expect(location.pathname).toBe("/portal/login");
});
