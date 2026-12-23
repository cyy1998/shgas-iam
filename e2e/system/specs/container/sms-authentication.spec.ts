import { CommonErrorCode } from "@iam/contracts-core";
import { expect, type Page } from "@playwright/test";
import { type E2ERunContext, readDeliveredSmsCode } from "../../src/runtime/e2e-context.ts";
import { test } from "../../src/runtime/e2e-test.ts";
import { accountBindingMobile, smsBindingMobile, smsBindingUsername } from "../../src/stubs/sms-provider.ts";

async function openLogin(page: Page, runtime: E2ERunContext) {
  const authorization = new URL("/sso/authorize", runtime.origin);
  authorization.search = new URLSearchParams({
    client: `${runtime.references.customSsoClientCode}-dual`,
    redirectUrl: `${runtime.origin}/e2e/custom-sso/callback`,
  }).toString();
  await page.goto(authorization.href);
  await expect(page).toHaveURL((url) => url.origin === runtime.origin && url.pathname === "/portal/login");
}

test("password login with a bound phone returns directly to the application", async ({ page, runtime }) => {
  await openLogin(page, runtime);
  await page.getByLabel("工号 / 账号").fill(smsBindingUsername);
  await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await expect(page).toHaveURL(`${runtime.origin}/e2e/custom-sso/callback`);
});

test("SMS login consumes the delivered code through APISIX and opens an IAM root session", async ({
  page,
  runtime,
}) => {
  const { origin } = runtime;
  await openLogin(page, runtime);
  await page.getByRole("tab", { name: "手机登录" }).click();
  await page.getByLabel("手机号").fill(smsBindingMobile);
  const [sent] = await Promise.all([
    page.waitForResponse(`${origin}/api/iam/auth/sms/send`),
    page.getByRole("button", { name: "获取验证码" }).click(),
  ]);
  expect(sent.status()).toBe(200);
  expect(sent.request().postDataJSON()).toMatchObject({ usage: "login", phoneNumber: smsBindingMobile });

  const code = await readDeliveredSmsCode(runtime, { phoneNumber: smsBindingMobile, purpose: "短信登录" });
  await page.getByPlaceholder("验证码", { exact: true }).fill(code);
  const [login] = await Promise.all([
    page.waitForResponse(`${origin}/api/iam/auth/login/mobile`),
    page.getByRole("button", { name: "安全登录" }).click(),
  ]);
  expect(login.status()).toBe(200);
  expect(login.request().postDataJSON()).toMatchObject({ phoneNumber: smsBindingMobile, code });
  expect((await page.context().cookies(origin)).find(({ name }) => name === "global_session")).toMatchObject({
    httpOnly: true,
    domain: new URL(origin).hostname,
  });
  const identity = await page.request.get(`${origin}/api/iam/sso/user-info`, { headers: { Client: "iam" } });
  expect(identity.status()).toBe(200);
  expect(await identity.json()).toMatchObject({ data: { profile: { username: smsBindingUsername } } });
  await expect(page).toHaveURL(`${origin}/e2e/custom-sso/callback`);
});

test("the post-login phone prompt sends and binds only through the IAM root session", async ({ page, runtime }) => {
  const { origin } = runtime;
  const accountMobile = `${origin}/api/iam/auth/account/mobile`;
  const data = { phoneNumber: accountBindingMobile };
  const headers = { Client: "iam" };
  const rejected = await page.request.post(`${accountMobile}/send-code`, { data, headers });
  expect(rejected.status()).toBe(401);
  const rejectedBinding = await page.request.post(accountMobile, { data: { ...data, code: "000000" }, headers });
  expect(rejectedBinding.status()).toBe(401);
  const retired = await page.request.post(`${origin}/api/iam/auth/sms/send`, { data: { ...data, usage: "bindPhone" } });
  expect(retired.status()).toBe(422);
  expect(await retired.json()).toMatchObject({ code: CommonErrorCode.ValidationFailed });

  await openLogin(page, runtime);
  await page.getByLabel("工号 / 账号").fill(runtime.references.adminUsername);
  await page.getByPlaceholder("请输入登录密码").fill(runtime.adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.getByLabel("手机号").fill(accountBindingMobile);
  expect((await page.context().cookies(origin)).find(({ name }) => name === "global_session")).toMatchObject({
    httpOnly: true,
    domain: new URL(origin).hostname,
  });
  const [sent] = await Promise.all([
    page.waitForResponse(`${accountMobile}/send-code`),
    page.getByRole("button", { name: "获取验证码" }).click(),
  ]);
  expect(sent.status()).toBe(200);
  expect(sent.request().postDataJSON()).toEqual(data);
  expect(await sent.request().headerValue("client")).toBe("iam");
  expect(await sent.request().headerValue("cookie")).toContain("global_session=");

  const code = await readDeliveredSmsCode(runtime, { phoneNumber: accountBindingMobile, purpose: "绑定或更换手机号" });
  await page.getByPlaceholder("验证码", { exact: true }).fill(code);
  let bindingRequests = 0;
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url() === accountMobile) bindingRequests += 1;
  });
  const [bound] = await Promise.all([
    page.waitForResponse(accountMobile),
    page.getByRole("button", { name: "绑定手机号" }).click(),
  ]);
  expect(bound.status()).toBe(200);
  expect(bound.request().postDataJSON()).toEqual({ ...data, code });
  expect(await bound.request().headerValue("client")).toBe("iam");
  expect(await bound.request().headerValue("cookie")).toContain("global_session=");
  await expect(page).toHaveURL(`${origin}/e2e/custom-sso/callback`);
  await expect
    .poll(
      async () => {
        const lookup = await page.request.get(
          `${origin}/api/iam/auth/recovery/users/${runtime.references.adminUsername}/masked-mobile`,
        );
        return { status: lookup.status(), body: await lookup.json() };
      },
      { timeout: 10_000 },
    )
    .toMatchObject({ status: 200, body: { data: { mobile: "138****5559" } } });
  expect(bindingRequests).toBe(1);
});
