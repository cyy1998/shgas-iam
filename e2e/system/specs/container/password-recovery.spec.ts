import { expect, type Page } from "@playwright/test";
import { readDeliveredSmsCode } from "../../src/runtime/e2e-context.ts";
import { test } from "../../src/runtime/e2e-test.ts";
import { smsBindingMobile, smsBindingUsername } from "../../src/stubs/sms-provider.ts";

test("two-step password recovery through APISIX revokes the old browser session", async ({
  browser,
  page,
  runtime,
}) => {
  const { origin } = runtime;
  const authorization = new URL("/sso/authorize", origin);
  authorization.search = new URLSearchParams({
    client: `${runtime.references.customSsoClientCode}-dual`,
    redirectUrl: `${origin}/e2e/custom-sso/callback`,
  }).toString();

  async function signIn(browserPage: Page, password: string) {
    await browserPage.goto(authorization.href);
    await browserPage.getByLabel("工号 / 账号").fill(smsBindingUsername);
    await browserPage.getByPlaceholder("请输入登录密码").fill(password);
    await browserPage.getByRole("button", { name: "安全登录" }).click();
    await expect(browserPage).toHaveURL(
      (url) => url.pathname === "/e2e/custom-sso/callback" && url.searchParams.has("token"),
    );
  }

  const identity = (browserPage: Page) =>
    browserPage.request.get(`${origin}/api/iam/sso/user-info`, { headers: { Client: "iam" } });
  await signIn(page, runtime.adminPassword);
  const before = await identity(page);
  expect(before.status()).toBe(200);
  expect(await before.json()).toMatchObject({ data: { profile: { username: smsBindingUsername } } });

  const recovery = await browser.newContext();
  try {
    const recoveryPage = await recovery.newPage();
    await recoveryPage.goto(`${origin}/portal/reset-password`);
    await recoveryPage.getByLabel("用户名").fill(smsBindingUsername);
    await recoveryPage.getByRole("button", { name: "下一步" }).click();
    const maskedMobile = "138****5558";
    await expect(recoveryPage.locator("input[readonly]")).toHaveValue(maskedMobile);

    const [sent] = await Promise.all([
      recoveryPage.waitForResponse(`${origin}/api/iam/auth/sms/send`),
      recoveryPage.getByRole("button", { name: "获取验证码" }).click(),
    ]);
    expect(sent.status()).toBe(200);
    expect(sent.request().postDataJSON()).toEqual({ usage: "password_reset", username: smsBindingUsername });
    const code = await readDeliveredSmsCode(runtime, { phoneNumber: smsBindingMobile, purpose: "找回密码" });
    const newPassword = "E2eRecovered42Password";
    await recoveryPage.getByPlaceholder("请输入验证码").fill(code);
    await recoveryPage.getByPlaceholder("请输入新密码", { exact: true }).fill(newPassword);
    await recoveryPage.getByPlaceholder("请再次输入新密码").fill(newPassword);
    const [reset] = await Promise.all([
      recoveryPage.waitForResponse(`${origin}/api/iam/auth/recovery/password-reset`),
      recoveryPage.getByRole("button", { name: "确定", exact: true }).click(),
    ]);
    expect(reset.status()).toBe(200);
    expect(reset.request().postDataJSON()).toMatchObject({
      username: smsBindingUsername,
      phoneNumber: maskedMobile,
      code,
    });
    expect(await reset.json()).toMatchObject({
      data: { passwordReset: true, sessionRevocation: "complete", revocationAudit: "recorded" },
    });
    await expect(recoveryPage.getByRole("dialog", { name: "密码重置完成" })).toBeVisible();
    expect((await identity(page)).status()).toBe(401);

    await signIn(recoveryPage, newPassword);
    const authenticated = await identity(recoveryPage);
    expect(authenticated.status()).toBe(200);
    expect(await authenticated.json()).toMatchObject({ data: { profile: { username: smsBindingUsername } } });
  } finally {
    await recovery.close();
  }
});
