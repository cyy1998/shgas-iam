import { ApiErrorCode, ClientStatus, IMAGE_CAPTCHA_PROOF_HEADER, LoginPageGuardDecision } from "@iam/contracts";
import { decryptLoginCredential } from "@iam/login-credential";
import { LOGIN_CREDENTIAL_KID } from "@sso/constants/config";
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
import { server } from "~sso/test/mocks/server";
import { fireEvent, screen, waitFor, within } from "~sso/test/render";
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

it("preserves leading and trailing spaces in the password login credential", async () => {
  const replace = observeContinuation();
  const password = "  secret 123  ";
  const testPrivateKey = "319b4e59ca80d7b4cc35955b63da4edf1ed51772ec8f33c0a4f769dda7b9fc65";
  const submittedPasswords: string[] = [];
  server.use(
    http.post<never, { credential: string }>("*/api/iam/auth/login/password", async ({ request }) => {
      const { credential } = await request.json();
      const { payload } = decryptLoginCredential(credential, { [LOGIN_CREDENTIAL_KID]: testPrivateKey });
      submittedPasswords.push(payload.password);
      return ok({ isMobileSet: true });
    }),
  );

  const { user } = renderSsoApp(loginPath);
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), password);
  await user.click(screen.getByRole("button", { name: /安全登录/ }));

  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(submittedPasswords).toEqual([password]);
});

it("binds a phone with a six-digit code after password login", async () => {
  const replace = observeContinuation();
  const phoneNumber = "13900000001";
  const sends: unknown[] = [];
  const writes: unknown[] = [];
  server.use(
    http.post("*/api/iam/auth/login/password", () => ok({ isMobileSet: false })),
    http.post("*/api/iam/auth/account/mobile/send-code", async ({ request }) => {
      expect(request.headers.get("Client")).toBe("iam");
      expect(request.credentials).toBe("include");
      sends.push(await request.json());
      return ok({ retryAfterSeconds: 42 });
    }),
    http.post("*/api/iam/auth/account/mobile", async ({ request }) => {
      expect(request.headers.get("Client")).toBe("iam");
      expect(request.credentials).toBe("include");
      writes.push(await request.json());
      return ok(true);
    }),
  );

  const { user } = renderSsoApp(loginPath);
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), "secret123");
  await user.click(screen.getByRole("button", { name: /安全登录/ }));
  expect(replace).not.toHaveBeenCalled();
  expect(screen.queryByRole("tab", { name: "手机登录" })).not.toBeInTheDocument();
  fill(await screen.findByPlaceholderText("请输入手机号"), phoneNumber);
  await user.click(screen.getByRole("button", { name: "获取验证码" }));
  expect(await screen.findByRole("button", { name: "42 s" })).toBeDisabled();
  expect(sends).toEqual([{ phoneNumber }]);
  const input = screen.getByPlaceholderText("验证码");
  expect(input).toHaveAttribute("autocomplete", "one-time-code");
  fill(input, "004217");
  await user.click(screen.getByRole("button", { name: /绑定手机号/ }));
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(writes).toEqual([{ phoneNumber, code: "004217" }]);
});

it("continues the original login when the user skips binding a phone", async () => {
  const replace = observeContinuation();
  const bind = vi.fn(() => ok(true));
  const send = vi.fn(() => ok({ retryAfterSeconds: 40 }));
  server.use(
    http.post("*/api/iam/auth/login/password", () => ok({ isMobileSet: false })),
    http.post("*/api/iam/auth/account/mobile", bind),
    http.post("*/api/iam/auth/account/mobile/send-code", send),
  );
  const { user } = renderSsoApp(loginPath);
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), "secret123");
  await user.click(screen.getByRole("button", { name: /安全登录/ }));
  const skip = await screen.findByRole("button", { name: "跳过" });
  expect(replace).not.toHaveBeenCalled();
  await user.click(skip);
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(send).not.toHaveBeenCalled();
  expect(bind).not.toHaveBeenCalled();
});

it("rejects a short SMS code and submits a six-digit code with its leading zeros", async () => {
  const replace = observeContinuation();
  const submitted = vi.fn();
  server.use(
    http.post("*/api/iam/auth/login/mobile", async ({ request }) => {
      submitted(await request.json());
      return ok({ isMobileSet: true, token: "sms-session" });
    }),
  );
  renderSsoApp(`${loginPath}&loginType=SMS`);
  fill(await screen.findByPlaceholderText("请输入手机号"), "17721462865");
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
  await waitFor(() => expect(replace).toHaveBeenCalledTimes(1));
  expect(submitted).toHaveBeenCalledExactlyOnceWith({ phoneNumber: "17721462865", code: "001234" });
});

it("uses the Custom SSO guard application name and resumes the handle after password login", async () => {
  const replace = observeContinuation();
  const clientStatus = vi.fn(() => new HttpResponse(null, { status: 503 }));
  server.use(
    http.get("*/sso/login-guard", () =>
      ok(loginGuardResult(LoginPageGuardDecision.Login, { clientCode: "expense", clientName: "费用报销" })),
    ),
    http.get("*/api/iam/auth/client/status", clientStatus),
  );
  const { user } = renderSsoApp(loginPath);
  expect(await screen.findByText("费用报销", { selector: ".client-name" })).toBeVisible();
  fill(screen.getByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), "secret123");
  await user.click(screen.getByRole("button", { name: /安全登录/ }));

  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
  expect(clientStatus).not.toHaveBeenCalled();
});

it.each(["", "BMN"])("continues a verified Custom SSO session with loginType=%s", async (loginType) => {
  const replace = observeContinuation();
  const guard = mockLoginGuard("continue");
  server.use(guard.handler);
  renderSsoApp(`${loginPath}&loginType=${loginType}`);

  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));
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
    http.get("*/oidc/login-guard", () => HttpResponse.json(loginGuardResult(LoginPageGuardDecision.Continue))),
    http.get("*/api/iam/auth/capabilities", () => ok({ wechatQrEnabled: true })),
  );
  try {
    renderSsoApp(`/portal/login?oidcReturn=${oidcReturn}`);
    await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(`/oidc/resume?oidcReturn=${oidcReturn}`));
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
      return proof ? serviceFailure(400, ApiErrorCode.LoginFailed, "账号或密码错误") : requireImageCaptcha();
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
  server.use(http.get("*/api/iam/sso/user-info", () => serviceFailure(401, ApiErrorCode.Unauthorized, "未登录")));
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
  fill(await screen.findByPlaceholderText(usernamePlaceholder), "zhangsan");
  fill(screen.getByPlaceholderText(passwordPlaceholder), "secret123");
  fireEvent.click(screen.getByRole("button", { name: /安全登录/ }));
  await waitFor(() => expect(replace).toHaveBeenCalledExactlyOnceWith(customResume));

  callback.searchParams.set("token", "local-session");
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
