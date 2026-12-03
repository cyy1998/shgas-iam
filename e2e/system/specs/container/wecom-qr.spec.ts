import { randomUUID } from "node:crypto";
import { devices, expect } from "@playwright/test";
import { loginToAdmin } from "../../src/journeys/admin-client-journey.ts";
import { standInForWecomAuthorization } from "../../src/journeys/wecom-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";
import { wecomBoundMember, wecomUnboundMember, wecomUnlinkMember } from "../../src/stubs/wecom-provider.ts";

test("public Custom SSO completes with WeCom QR on the same hostname", async ({ runtime, browser, page }) => {
  const desktopOrigin = runtime.origin;
  const mobileOrigin = runtime.wecomMobileOrigin;
  const client = `${runtime.references.customSsoClientCode}-dual`;
  const destination = `${desktopOrigin}/e2e/custom-sso/callback`;
  const state = randomUUID();
  const authorization = new URL("/sso/authorize", desktopOrigin);
  authorization.search = new URLSearchParams({ client, redirectUrl: destination, state }).toString();

  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const mobilePage = await phone.newPage();
    await standInForWecomAuthorization(mobilePage, {
      mobileOrigin,
      member: wecomBoundMember,
      runId: runtime.references.runId,
    });

    await page.goto(authorization.href);
    await expect(page).toHaveURL((url) => url.origin === desktopOrigin && url.pathname === "/portal/login");
    const login = new URL(page.url());
    const started = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === desktopOrigin && url.pathname === "/api/iam/auth/wechat-qr";
    });
    await page.getByRole("button", { name: "企业微信扫码登录" }).click();
    const startResponse = await started;
    expect(startResponse.status()).toBe(200);
    expect(Object.fromEntries(new URL(startResponse.url()).searchParams)).toEqual({
      protocol: "custom_sso",
      ssoReturn: login.searchParams.get("ssoReturn"),
    });
    const mobileLink = await page.getByRole("link", { name: "企业微信扫码链接" }).getAttribute("href");
    if (!mobileLink) throw new Error("WeCom QR did not expose its mobile destination");
    const qrUrl = new URL(mobileLink);
    expect(qrUrl.origin).toBe(mobileOrigin);
    expect(qrUrl.protocol).toBe("https:");
    expect(qrUrl.hostname).toBe(new URL(desktopOrigin).hostname);

    const confirmation = await mobilePage.goto(qrUrl.href);
    expect(confirmation?.status()).toBe(200);
    const resumed = page.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === desktopOrigin && url.pathname === "/sso/resume";
    });
    await mobilePage.getByRole("button", { name: "确认登录" }).click();

    const resumeResponse = await resumed;
    expect(resumeResponse.status()).toBe(302);
    expect(new URL(resumeResponse.url()).search).toBe(login.search);
    await expect(page).toHaveURL((url) => `${url.origin}${url.pathname}` === destination);
    const callback = new URL(page.url());
    expect(callback.searchParams.get("state")).toBe(state);
    expect(callback.searchParams.get("token")).toBeTruthy();
    const cookies = await page.context().cookies(desktopOrigin);
    expect(cookies.find(({ name }) => name === "global_session")).toMatchObject({
      domain: new URL(desktopOrigin).hostname,
      path: "/",
      httpOnly: true,
      sameSite: "Lax",
    });
    expect((await phone.cookies()).some(({ name }) => name === "global_session")).toBe(false);
  } finally {
    await phone.close();
  }
});

test("WeCom confirmation on the public phone updates the originating internal browser", async ({
  runtime,
  browser,
  page,
  request,
}) => {
  const desktopOrigin = runtime.internalOrigin;
  const mobileOrigin = runtime.wecomMobileOrigin;
  const client = `${runtime.references.customSsoClientCode}-dual`;
  const destination = `${desktopOrigin}/e2e/custom-sso/callback`;
  const authorization = new URL("/sso/authorize", desktopOrigin);
  authorization.search = new URLSearchParams({ client, redirectUrl: destination, state: randomUUID() }).toString();

  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const mobilePage = await phone.newPage();
    await standInForWecomAuthorization(mobilePage, {
      mobileOrigin,
      member: wecomUnboundMember,
      runId: runtime.references.runId,
    });
    const desktopNetwork = await page.context().newCDPSession(page);
    await desktopNetwork.send("Network.enable");
    const streamRequests = new Map<string, string>();
    const events: Array<{ url: string; status: string }> = [];
    desktopNetwork.on("Network.responseReceived", ({ requestId, response }) => {
      if (response.mimeType === "text/event-stream") streamRequests.set(requestId, response.url);
    });
    desktopNetwork.on("Network.eventSourceMessageReceived", ({ requestId, data }) => {
      const url = streamRequests.get(requestId);
      if (url && data) events.push({ url, status: JSON.parse(data).status });
    });

    await page.goto(authorization.href);
    await expect(page).toHaveURL((url) => url.origin === desktopOrigin && url.pathname === "/portal/login");
    await page.getByRole("button", { name: "企业微信扫码登录" }).click();
    const mobileLink = await page.getByRole("link", { name: "企业微信扫码链接" }).getAttribute("href");
    if (!mobileLink) throw new Error("WeCom QR did not expose its mobile destination");
    const qrUrl = new URL(mobileLink);
    expect(qrUrl.origin).toBe(mobileOrigin);
    expect(qrUrl.protocol).toBe("https:");
    expect(qrUrl.hostname).not.toBe(new URL(desktopOrigin).hostname);
    expect(qrUrl.pathname).toMatch(/^\/sso\/wechat-qr\/mobile\/[a-zA-Z0-9_-]+$/u);
    expect(qrUrl.search + qrUrl.hash + qrUrl.username + qrUrl.password).toBe("");
    const insecureMobile = new URL(qrUrl.pathname, runtime.origin);
    const insecureResponse = await request.get(insecureMobile.href, {
      headers: { "X-Forwarded-Proto": "https" },
      maxRedirects: 0,
    });
    expect(insecureResponse.status()).toBe(404);
    expect(insecureResponse.headers()["set-cookie"]).toBeUndefined();

    const requestId = qrUrl.pathname.split("/").at(-1);
    const streamPath = `/api/iam/auth/wechat-qr/${requestId}/events`;
    const desktopStatuses = () =>
      events
        .filter(({ url }) => {
          const stream = new URL(url);
          return stream.origin === desktopOrigin && stream.pathname === streamPath;
        })
        .map(({ status }) => status);
    await expect.poll(desktopStatuses).toContain("waiting");

    const callback = mobilePage.waitForResponse((response) => {
      const url = new URL(response.url());
      return url.origin === mobileOrigin && url.pathname === "/sso/wechat-qr/mobile/callback";
    });
    const confirmation = await mobilePage.goto(qrUrl.href);
    expect(confirmation?.status()).toBe(200);
    const callbackResponse = await callback;
    expect(callbackResponse.status()).toBe(303);
    const location = callbackResponse.headers().location;
    if (!location) throw new Error("WeCom callback did not redirect to mobile confirmation");
    expect(location).toMatch(/^\/sso\/wechat-qr\/mobile\/confirm\/[a-zA-Z0-9_-]+$/u);
    await expect(mobilePage).toHaveURL(new URL(location, mobileOrigin).href);
    expect(new Set(desktopStatuses())).toEqual(new Set(["waiting"]));

    const [decision] = await Promise.all([
      mobilePage.waitForResponse((response) => {
        const url = new URL(response.url());
        return (
          url.origin === mobileOrigin &&
          url.pathname === "/sso/wechat-qr/mobile/decision" &&
          response.request().method() === "POST"
        );
      }),
      mobilePage.getByRole("button", { name: "确认登录" }).click(),
    ]);
    expect(decision.ok()).toBe(true);
    await expect.poll(desktopStatuses).toContain("binding_required");
    await expect(mobilePage).toHaveURL((url) => url.origin === mobileOrigin);
    await expect(page).toHaveURL((url) => url.origin === desktopOrigin && url.pathname === "/portal/login");
    for (const context of [page.context(), phone]) {
      const cookies = await context.cookies([desktopOrigin, mobileOrigin]);
      expect(cookies.some(({ name }) => name === "global_session")).toBe(false);
    }
  } finally {
    await phone.close();
  }
});

test("WeCom confirmation continues the original Custom SSO request after switching tabs and unlinking", async ({
  runtime,
  browser,
  page,
}) => {
  const desktopOrigin = runtime.internalOrigin;
  const mobileOrigin = runtime.wecomMobileOrigin;
  const adminOrigin = runtime.origin;
  const client = `${runtime.references.customSsoClientCode}-dual`;
  const delegatee = runtime.references.delegateeUsername;
  const destination = `${desktopOrigin}/e2e/custom-sso/callback`;
  const authorization = new URL("/sso/authorize", desktopOrigin);
  const state = randomUUID();
  authorization.search = new URLSearchParams({ client, redirectUrl: destination, state }).toString();

  const admin = await browser.newContext({ baseURL: adminOrigin });
  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  try {
    const adminPage = await admin.newPage();
    await loginToAdmin({
      adminPassword: runtime.adminPassword,
      adminUsername: runtime.references.adminUsername,
      origin: adminOrigin,
      page: adminPage,
    });
    const mobilePage = await phone.newPage();
    await standInForWecomAuthorization(mobilePage, {
      mobileOrigin,
      member: wecomUnlinkMember,
      runId: runtime.references.runId,
    });
    await page.goto(authorization.href);
    await expect(page).toHaveURL((url) => url.origin === desktopOrigin && url.pathname === "/portal/login");
    const qrSwitch = page.getByRole("button", { name: "企业微信扫码登录" });
    const desktopNetwork = await page.context().newCDPSession(page);
    await desktopNetwork.send("Network.enable");
    const streams = new Set<string>();
    let confirmed = false;
    const completionRequests: string[] = [];
    desktopNetwork.on("Network.responseReceived", ({ requestId, response }) => {
      if (/^\/api\/iam\/auth\/wechat-qr\/[^/]+\/events$/u.test(new URL(response.url).pathname)) streams.add(requestId);
    });
    desktopNetwork.on("Network.eventSourceMessageReceived", ({ requestId, data }) => {
      if (streams.has(requestId) && JSON.parse(data).status === "confirmed") confirmed = true;
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname.endsWith("/complete")) completionRequests.push(request.url());
    });
    await qrSwitch.click();
    const mobileLink = await page.getByRole("link", { name: "企业微信扫码链接" }).getAttribute("href");
    if (!mobileLink) throw new Error("WeCom QR did not expose its mobile destination");
    const requestId = new URL(mobileLink).pathname.split("/").at(-1);
    const completePath = `/api/iam/auth/wechat-qr/${requestId}/complete`;

    await page.getByRole("button", { name: "账号登录" }).click();
    await page.getByLabel("工号 / 账号").fill(delegatee);
    expect((await mobilePage.goto(mobileLink))?.status()).toBe(200);
    await mobilePage.getByRole("button", { name: "确认登录" }).click();
    await expect.poll(() => confirmed).toBe(true);
    await expect(page.getByLabel("工号 / 账号")).toHaveValue(delegatee);
    expect(completionRequests).toEqual([]);
    expect((await page.context().cookies([desktopOrigin])).some(({ name }) => name === "global_session")).toBe(false);

    await page.getByRole("tab", { name: "手机登录" }).click();
    const unlink = await adminPage.request.post(`/api/iam/admin/users/${encodeURIComponent(delegatee)}/unlink-wecom`, {
      headers: { Client: "iam-admin" },
    });
    expect(unlink.status()).toBe(200);
    expect(await unlink.json()).toMatchObject({ code: 200, data: { changed: true } });
    expect(completionRequests).toEqual([]);
    const completion = page.waitForResponse((candidate) => new URL(candidate.url()).pathname === completePath);
    await qrSwitch.click();
    const delivered = await completion;
    expect(delivered.ok()).toBe(true);
    await expect(page).toHaveURL((url) => `${url.origin}${url.pathname}` === destination);
    const result = new URL(page.url());
    expect(result.searchParams.get("state")).toBe(state);
    const token = result.searchParams.get("token");
    if (!token) throw new Error("The original Custom SSO callback did not receive a session");
    expect(completionRequests).toHaveLength(1);
    const identity = await page.request.get(`${desktopOrigin}/api/iam/sso/user-info`, {
      headers: { Client: client, Authorization: token },
    });
    expect(identity.status()).toBe(200);
    expect(await identity.json()).toMatchObject({ data: { profile: { username: delegatee } } });
    expect((await page.context().cookies([desktopOrigin])).find(({ name }) => name === "global_session")).toMatchObject(
      {
        domain: new URL(desktopOrigin).hostname,
        path: "/",
        httpOnly: true,
        sameSite: "Lax",
      },
    );
    expect((await page.context().cookies([mobileOrigin])).some(({ name }) => name === "global_session")).toBe(false);
    expect((await phone.cookies()).some(({ name }) => name === "global_session")).toBe(false);
  } finally {
    await Promise.all([admin.close(), phone.close()]);
  }
});
