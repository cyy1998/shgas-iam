import { randomUUID } from "node:crypto";
import { expect } from "@playwright/test";
import { createPkceS256Pair, receiveOidcAuthorizationCallback } from "../../src/journeys/oidc-rp.ts";
import { readDeliveredSmsCode } from "../../src/runtime/e2e-context.ts";
import { test } from "../../src/runtime/e2e-test.ts";
import { accountBindingMobile, smsBindingMobile, smsBindingUsername } from "../../src/stubs/sms-provider.ts";

test("OIDC resumes once after phone binding and again after SMS account switching", async ({ page, runtime }) => {
  const { origin, references } = runtime;
  const redirectUri = references.oidcRedirectUri;
  async function start() {
    const state = randomUUID();
    const url = new URL("/oidc/auth", origin);
    url.search = new URLSearchParams({
      client_id: references.oidcClientCode,
      redirect_uri: redirectUri,
      response_type: "code",
      scope: "openid profile",
      code_challenge: createPkceS256Pair().challenge,
      code_challenge_method: "S256",
      state,
      prompt: "login",
    }).toString();
    await page.goto(url.href);
    await expect(page.getByLabel("工号 / 账号")).toBeVisible();
    const { search } = new URL(page.url());
    return async () => {
      await expect(page).toHaveURL((url) => url.pathname === new URL(redirectUri).pathname);
      receiveOidcAuthorizationCallback(page.url(), { redirectUri, state });
      const replay = await page.request.get(`${origin}/oidc/resume${search}`, { maxRedirects: 0 });
      expect(replay.status()).toBe(400);
    };
  }

  const afterBinding = await start();
  await page.getByLabel("工号 / 账号").fill(references.adminUsername);
  await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.getByLabel("手机号").fill(accountBindingMobile);
  await page.getByRole("button", { name: "获取验证码" }).click();
  const bindingCode = await readDeliveredSmsCode(runtime, {
    phoneNumber: accountBindingMobile,
    purpose: "绑定或更换手机号",
  });
  await page.getByPlaceholder("验证码", { exact: true }).fill(bindingCode);
  await page.getByRole("button", { name: "绑定手机号" }).click();
  await afterBinding();

  const afterSms = await start();
  await page.getByRole("tab", { name: "手机登录" }).click();
  await page.getByLabel("手机号").fill(smsBindingMobile);
  await page.getByRole("button", { name: "获取验证码" }).click();
  const smsCode = await readDeliveredSmsCode(runtime, { phoneNumber: smsBindingMobile, purpose: "短信登录" });
  await page.getByPlaceholder("验证码", { exact: true }).fill(smsCode);
  await page.getByRole("button", { name: "安全登录" }).click();
  await afterSms();
  const identity = await page.request.get(`${origin}/api/iam/sso/user-info`, { headers: { Client: "iam" } });
  expect(await identity.json()).toMatchObject({ data: { profile: { username: smsBindingUsername } } });
});
