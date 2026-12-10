import { AuthErrorCode, IMAGE_CAPTCHA_PROOF_HEADER } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { http } from "msw";
import { expect, it } from "vitest";
import { mockImageCaptchaFallback, ok, requireImageCaptcha, serviceFailure } from "~sso/test/mocks/auth";
import "~sso/test/mocks/cap-widget";
import { server } from "~sso/test/mocks/server";
import { fireEvent, screen, waitFor, within } from "~sso/test/render";
import { registerSsoAppLifecycle, renderSsoApp } from "~sso/test/render-app";
import { registerMswLifecycle } from "~sso/test/setup-msw";

registerMswLifecycle();
registerSsoAppLifecycle();

const lookupPath = "*/api/iam/auth/recovery/users/:username/masked-mobile";
const smsPath = "*/api/iam/auth/sms/send";
const resetPath = "*/api/iam/auth/recovery/password-reset";

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

function next() {
  fireEvent.click(screen.getByRole("button", { name: "下一步" }));
}

async function enterUsername(username = "zhangsan") {
  fill(await screen.findByPlaceholderText("请输入用户名"), username);
  next();
}

async function enterNewPassword() {
  renderSsoApp("/portal/reset-password?client=iam-admin");
  await enterUsername();
  fireEvent.click(await screen.findByRole("button", { name: "获取验证码" }));
  await screen.findByRole("button", { name: /秒后重试/ });
  fill(screen.getByPlaceholderText("请输入验证码"), "012345");
  fill(await screen.findByPlaceholderText("请输入新密码"), "Abc12345");
  fill(screen.getByPlaceholderText("请再次输入新密码"), "Abc12345");
  return screen.getByRole("button", { name: /确\s*定/ });
}

it("sends a recovery SMS, retains the code after validation and resets with the exact submitted fields", async () => {
  const sends: unknown[] = [];
  const writes: unknown[] = [];
  server.use(
    http.post(smsPath, async ({ request }) => {
      sends.push(await request.json());
      return ok({ retryAfterSeconds: 37 });
    }),
    http.post(resetPath, async ({ request }) => {
      writes.push(await request.json());
      return ok({ passwordReset: true, sessionRevocation: "complete", revocationAudit: "recorded" });
    }),
  );
  const submit = await enterNewPassword();
  expect(screen.getByRole("button", { name: "37 秒后重试" })).toBeDisabled();
  expect(sends).toEqual([{ username: "zhangsan", usage: "password_reset" }]);
  setPasswords("lettersOnly");
  fireEvent.click(submit);
  expect(await screen.findByText("密码必须同时包含字母和数字")).toBeVisible();
  expect(screen.getByPlaceholderText("请输入验证码")).toHaveValue("012345");
  expect(writes).toEqual([]);
  setPasswords("Abc12345");
  fireEvent.click(submit);
  expect(await screen.findByRole("dialog", { name: "密码重置完成" })).toBeVisible();
  expect(writes).toEqual([
    { username: "zhangsan", phoneNumber: "138****0000", code: "012345", newPassword: "Abc12345" },
  ]);
});

function setPasswords(password: string) {
  fill(screen.getByPlaceholderText("请输入新密码"), password);
  fill(screen.getByPlaceholderText("请再次输入新密码"), password);
}

it.each([true, { passwordReset: true, sessionRevocation: "complete" }])(
  "asks the user to confirm the result after a malformed success response",
  async (body) => {
    let submissions = 0;
    server.use(
      http.post(resetPath, () => {
        submissions++;
        return ok(body);
      }),
    );
    fireEvent.click(await enterNewPassword());
    expect(await screen.findByText(/请先确认变更是否已生效/)).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "密码重置完成" })).not.toBeInTheDocument();
    expect(submissions).toBe(1);
  },
);

it.each([
  { code: AuthErrorCode.SmsDailyLimit, seconds: "86400", nextAccountWaits: false },
  { code: AuthErrorCode.SmsSourceLimit, seconds: "37", nextAccountWaits: true },
])(
  "keeps the $code waiting period within its scope after changing accounts",
  async ({ code, seconds, nextAccountWaits }) => {
    server.use(
      http.get(lookupPath, ({ params }) =>
        ok({ mobile: params.username === "zhangsan" ? "138****0000" : "139****0001" }),
      ),
      http.post(smsPath, () => serviceFailure(429, code, "请稍后重试", { "Retry-After": seconds })),
    );
    renderSsoApp("/portal/reset-password");
    await enterUsername();
    fireEvent.click(await screen.findByRole("button", { name: "获取验证码" }));
    const waiting = { name: new RegExp(nextAccountWaits ? "3[0-7] 秒后重试" : "86[0-9]{3} 秒后重试") };
    expect(await screen.findByRole("button", waiting)).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    await enterUsername("lisi");
    if (nextAccountWaits) {
      expect(await screen.findByRole("button", waiting)).toBeDisabled();
    } else {
      expect(await screen.findByRole("button", { name: "获取验证码" })).toBeEnabled();
    }

    fireEvent.click(screen.getByRole("button", { name: "上一步" }));
    await enterUsername();
    expect(await screen.findByRole("button", waiting)).toBeDisabled();
  },
);

it("guides recovery after an unknown result and an invalid code, retaining the SMS countdown", async () => {
  let attempts = 0;
  server.use(
    http.post(resetPath, () => {
      attempts++;
      return attempts === 1
        ? serviceFailure(500, CommonErrorCode.InternalError, "服务器内部错误")
        : serviceFailure(400, AuthErrorCode.InvalidVerificationCode, "验证码错误");
    }),
  );

  const submit = await enterNewPassword();
  fireEvent.click(submit);
  expect(await screen.findByText(/请先确认变更是否已生效.*在本页重新获取验证码/)).toBeVisible();
  expect(attempts).toBe(1);

  fireEvent.click(submit);
  expect(await screen.findByText("验证码无效，请检查输入，或在本页重新获取验证码。")).toBeVisible();
  expect(await screen.findByRole("button", { name: /秒后重试/ })).toBeDisabled();
  expect(screen.queryByRole("dialog", { name: "密码重置完成" })).not.toBeInTheDocument();
  expect(attempts).toBe(2);
});

it("verifies each recovery operation inline and reports revocation and audit after reset", async () => {
  const { handlers, capAttempts } = mockImageCaptchaFallback();
  const proofs: (string | null)[] = [];
  const submissions: unknown[] = [];
  const proofHeader = (request: Request) => request.headers.get(IMAGE_CAPTCHA_PROOF_HEADER);
  server.use(
    ...handlers,
    http.get(lookupPath, ({ request }) =>
      proofHeader(request) === "test-proof" ? ok({ mobile: "138****0000" }) : requireImageCaptcha(),
    ),
    http.post(smsPath, ({ request }) => {
      const proof = proofHeader(request);
      proofs.push(proof);
      return proof === "test-proof" ? ok({ retryAfterSeconds: 37 }) : requireImageCaptcha();
    }),
    http.post(resetPath, async ({ request }) => {
      const proof = proofHeader(request);
      submissions.push({ body: await request.json(), proof });
      return proof === "test-proof"
        ? ok({ passwordReset: true, sessionRevocation: "incomplete", revocationAudit: "failed_after_effect" })
        : requireImageCaptcha();
    }),
  );
  renderSsoApp("/portal/reset-password?client=iam-admin");
  await enterUsername();
  await verifyInlineCaptcha();
  fireEvent.click(await screen.findByRole("button", { name: "获取验证码" }));
  await verifyInlineCaptcha();
  expect(await screen.findByRole("button", { name: /秒后重试/ })).toBeDisabled();
  expect(proofs).toEqual([null, "test-proof"]);
  fill(screen.getByPlaceholderText("请输入验证码"), "012345");
  setPasswords("Abc12345");
  fireEvent.click(screen.getByRole("button", { name: /确\s*定/ }));
  await verifyInlineCaptcha();
  const done = within(await screen.findByRole("dialog", { name: "密码重置完成" }));
  expect(done.getByText(/部分会话尚未确认下线.*核对活跃会话/)).toBeVisible();
  expect(done.getByText(/会话撤销审计尚未确认/)).toBeVisible();
  expect(capAttempts.filter(({ action }) => action === "passwordReset")).toEqual([
    { method: "POST", action: "passwordReset" },
  ]);
  const body = { username: "zhangsan", phoneNumber: "138****0000", code: "012345", newPassword: "Abc12345" };
  expect(submissions).toEqual([
    { body, proof: null },
    { body, proof: "test-proof" },
  ]);
});

it("shows a security verification error and allows another account lookup when Cap fails without a ticket", async () => {
  const { handlers, capAttempts } = mockImageCaptchaFallback();
  let lookups = 0;
  server.use(
    ...handlers,
    http.get(lookupPath, () => {
      lookups++;
      return lookups === 1
        ? serviceFailure(400, AuthErrorCode.HumanVerificationRequired, "需要人机校验")
        : ok({ mobile: "138****0000" });
    }),
  );
  renderSsoApp("/portal/reset-password");
  await enterUsername();

  expect(await screen.findByText("安全校验失败，请重试")).toBeVisible();
  expect(screen.getByPlaceholderText("请输入用户名")).toHaveValue("zhangsan");
  expect(lookups).toBe(1);
  expect(capAttempts).toEqual([{ method: "POST", action: "openUserInfoLookup" }]);

  next();
  expect(await screen.findByRole("button", { name: "获取验证码" })).toBeEnabled();
  expect(lookups).toBe(2);
});

it("shows the hourly server wait while keeping the reset form available", async () => {
  const message = "短信发送已达到小时上限，请稍后重试";
  server.use(
    http.post(smsPath, () => serviceFailure(429, AuthErrorCode.SmsHourlyLimit, message, { "Retry-After": "3600" })),
  );
  renderSsoApp("/portal/reset-password");
  await enterUsername();
  fireEvent.click(await screen.findByRole("button", { name: "获取验证码" }));
  expect(await screen.findByText(message)).toBeVisible();
  expect(await screen.findByRole("button", { name: "3600 秒后重试" })).toBeDisabled();
  expect(screen.getByPlaceholderText("请输入新密码")).toBeVisible();
});

async function verifyInlineCaptcha() {
  const captcha = within(await screen.findByRole("group", { name: "图片验证码" }));
  await captcha.findByAltText("图片验证码");
  fill(captcha.getByLabelText("图片验证码"), "AC9TV3");
  fireEvent.click(captcha.getByRole("button", { name: /^验\s*证$/ }));
}

it("blocks SMS send, verification and reset when the user has no bound phone", async () => {
  const requests: string[] = [];
  server.use(
    http.get(lookupPath, () => ok({ mobile: null })),
    ...[smsPath, resetPath].map((path) =>
      http.post(path, ({ request }) => {
        requests.push(request.url);
        return ok(null);
      }),
    ),
  );
  renderSsoApp("/portal/reset-password");
  await enterUsername();
  expect(await screen.findByText("无法获取绑定手机号", { exact: true })).toBeVisible();
  expect(screen.queryByRole("button", { name: "获取验证码" })).not.toBeInTheDocument();
  expect(screen.queryByPlaceholderText("请输入新密码")).not.toBeInTheDocument();
  expect(requests).toEqual([]);
});

it("carries the username and continuation through the forgot-password round trip", async () => {
  const query = new URLSearchParams({
    ssoReturn: "a".repeat(43),
  });
  const { user } = renderSsoApp(`/portal/login?${query}`);
  fill(await screen.findByPlaceholderText("请输入您的工号"), "zhangsan");
  await user.click(screen.getByRole("button", { name: "忘记密码？" }));

  expect(await screen.findByPlaceholderText("请输入用户名")).toHaveValue("zhangsan");
  expect(location.pathname).toBe("/portal/reset-password");
  expect(new URLSearchParams(location.search).get("ssoReturn")).toBe(query.get("ssoReturn"));

  await user.click(screen.getByRole("button", { name: /返回登录/ }));
  await waitFor(() => expect(location.pathname + location.search).toBe(`/portal/login?${query}`));
  expect(await screen.findByPlaceholderText("请输入您的工号")).toBeVisible();
});
