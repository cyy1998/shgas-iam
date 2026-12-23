import { randomUUID } from "node:crypto";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, type Page } from "@playwright/test";
import { callAdminTrpcMutation, callAdminTrpcQuery } from "../../src/admin-rpc";
import {
  isSuccessfulRpcResponse,
  loginToAdmin,
  readClientSsoDetail,
  runClientProtocolLifecycleAction,
} from "../../src/journeys/admin-client-journey.ts";
import { createPkceS256Pair, receiveOidcAuthorizationCallback, verifySignedJwt } from "../../src/journeys/oidc-rp.ts";
import type { E2ERunContext } from "../../src/runtime/e2e-context.ts";
import { test } from "../../src/runtime/e2e-test.ts";

test.use({ trace: "off", video: "off", screenshot: "off" });

async function copyIssuedSecret(page: Page) {
  const plaintext = page.getByRole("region", { name: "新 SSO Secret 明文" });
  const value = plaintext.getByText(/^[\w-]{43}$/u);
  await expect(value).toBeVisible();
  const secret = await value.textContent();
  if (!secret) throw new Error("Missing one-time SSO secret");
  await plaintext.getByRole("button", { name: "复制 Secret" }).click();
  await expect(plaintext.getByRole("status", { name: "复制结果" })).toHaveText("已复制到剪贴板");
  return secret;
}

async function createClient(page: Page, runtime: E2ERunContext) {
  const { adminPassword, origin, references, backchannelLogoutUri } = runtime;
  const clientCode = `e2e-confidential-${randomUUID()}`;
  await loginToAdmin({ page, adminPassword, adminUsername: references.adminUsername, origin });
  await page.goto("/iam-admin/clients");
  await page.getByRole("button", { name: "新建应用" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("应用编码").fill(clientCode);
  await dialog.getByLabel("应用名称").fill("E2E Confidential RP");
  await dialog.getByLabel("通用应用密钥").fill(randomUUID());
  await dialog.getByRole("button", { name: "创建并编辑" }).click();
  await page.getByRole("tab", { name: "SSO 配置" }).click();
  await page.getByLabel("SSO 协议", { exact: true }).click();
  await page.getByTitle("OIDC", { exact: true }).click();
  await page.getByLabel("OIDC 客户端类型").click();
  await page.getByTitle("Confidential（使用客户端 Secret）").click();
  const redirect = page.getByLabel("登录Redirect URIs");
  await redirect.fill(references.oidcRedirectUri);
  await redirect.press("Enter");
  await page.getByLabel("Back-Channel Logout 回调地址").fill(backchannelLogoutUri);
  await page.getByLabel("要求携带会话标识 sid").click();
  await page.getByLabel("启用在线 Refresh Token").click();
  await page.getByRole("button", { name: "保存协议及配置" }).click();
  const secret = await copyIssuedSecret(page);
  await runClientProtocolLifecycleAction(page, "启用");
  expect(await readClientSsoDetail(page, clientCode)).toMatchObject({
    ssoEnabled: true,
    ssoConfig: { clientType: "confidential", backchannelLogoutUri, backchannelLogoutSessionRequired: true },
  });
  await expect(page.getByRole("button", { name: "读取当前 Secret" })).toHaveCount(0);
  await page.reload();
  await expect(page.getByRole("button", { name: "停用 SSO" })).toBeVisible();
  await expect(page.getByText(secret, { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "读取当前 Secret" })).toHaveCount(0);
  return { clientCode, secret };
}

function basic(clientCode: string, secret: string) {
  return { Authorization: `Basic ${Buffer.from(`${clientCode}:${secret}`).toString("base64")}` };
}

async function login(page: Page, runtime: E2ERunContext, clientCode: string, secret: string) {
  const { origin, adminPassword, references } = runtime;
  const redirectUri = references.oidcRedirectUri;
  const pkce = createPkceS256Pair();
  const state = randomUUID();
  const nonce = randomUUID();
  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientCode,
    redirect_uri: redirectUri,
    scope: "openid",
    state,
    nonce,
    code_challenge: pkce.challenge,
    code_challenge_method: "S256",
  });
  await page.goto(`${origin}/oidc/auth?${params}`);
  await expect(page).toHaveURL(/\/portal\/login\?/u);
  await page.getByLabel("工号 / 账号").fill(references.adminUsername);
  await page.getByPlaceholder("请输入登录密码").fill(adminPassword);
  await page.getByRole("button", { name: "安全登录" }).click();
  await page.getByRole("button", { name: "跳过", exact: true }).click();
  await expect(page).toHaveURL((url) => url.href.startsWith(`${redirectUri}?`));
  const { code } = receiveOidcAuthorizationCallback(page.url(), { redirectUri, state });
  const response = await page.request.post("/oidc/token", {
    headers: basic(clientCode, secret),
    form: { grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: pkce.verifier },
  });
  expect(response.status()).toBe(200);
  const tokens = await response.json();
  expect(tokens).toMatchObject({
    id_token: expect.any(String),
    refresh_token: expect.any(String),
    access_token: expect.any(String),
  });
  return { nonce, idToken: tokens.id_token, refreshToken: tokens.refresh_token, accessToken: tokens.access_token };
}

test("T6 Admin rotates a confidential RP secret and revocation takes effect on the next token request", async ({
  runtime,
  browser,
  page,
}) => {
  const { clientCode, secret } = await createClient(page, runtime);
  const rp = await browser.newPage({ baseURL: runtime.origin });
  const tokens = await login(rp, runtime, clientCode, secret);
  await rp.close();
  const rotate = page.getByRole("button", { name: "轮换 SSO Secret" });
  await expect(page.getByLabel("重叠期（小时）")).toHaveValue("24");
  await rotate.click();
  await page.getByRole("button", { name: "确认轮换" }).click();
  const current = await copyIssuedSecret(page);
  expect(current).not.toBe(secret);
  const previous = page.getByRole("region", { name: "旧凭据" });
  await expect(previous.getByText("旧凭据（重叠期内）")).toBeVisible();
  await expect(page.getByText("尚未观测到旧密钥调用")).toBeVisible();
  let refreshToken = tokens.refreshToken;
  async function refresh(credential: string, status: 200 | 401) {
    const response = await page.request.post("/oidc/token", {
      headers: basic(clientCode, credential),
      form: { grant_type: "refresh_token", refresh_token: refreshToken },
    });
    expect(response.status()).toBe(status);
    const body = await response.json();
    if (status === 401) {
      expect(body.error).toBe("invalid_client");
      return;
    }
    expect(body).toMatchObject({ access_token: expect.any(String), refresh_token: expect.any(String) });
    refreshToken = body.refresh_token;
  }
  await refresh(secret, 200);
  await refresh(current, 200);
  await expect
    .poll(async () => {
      const detail = await callAdminTrpcQuery(page.request, "admin.clientSso.detail", { clientCode });
      return detail.ssoSecretState.previous?.lastUsedAt;
    })
    .toBeTruthy();
  await page.reload();
  await expect(page.getByText(/^最近调用 /u)).toBeVisible();
  await expect(page.getByText(current, { exact: true })).toHaveCount(0);
  await rotate.click();
  await expect(page.getByRole("button", { name: "确认强制轮换" })).toBeVisible();
  await expect(page.getByRole("button", { name: "确认轮换", exact: true })).toHaveCount(0);
  await page.getByRole("button", { name: /取\s*消/u }).click();
  const blocked = await page.request.post("/api/iam/rpc/admin.clientSso.rotateSecret", {
    headers: { Client: runtime.references.adminClientCode },
    data: { clientCode, overlapHours: 24, forceReplacePrevious: false },
  });
  expect(blocked.status()).toBe(409);
  expect(await blocked.json()).toMatchObject({
    error: { data: { serviceCode: DirectoryErrorCode.AdminClientSsoSecretOverlapActive } },
  });
  await page.getByRole("button", { name: "提前撤销旧密钥" }).click();
  await Promise.all([
    page.waitForResponse((response) => isSuccessfulRpcResponse(response, "admin.clientSso.revokePreviousSecret")),
    page.getByRole("button", { name: "确认撤销旧密钥" }).click(),
  ]);
  await refresh(secret, 401);
  await expect(previous).toHaveCount(0);
  await refresh(current, 200);
  await page.getByRole("button", { name: "紧急撤销全部密钥" }).click();
  await Promise.all([
    page.waitForResponse((response) => isSuccessfulRpcResponse(response, "admin.clientSso.revokeAllSecrets")),
    page.getByRole("button", { name: "确认撤销全部" }).click(),
  ]);
  await refresh(current, 401);
  await expect(page.getByText("暂无有效密钥")).toBeVisible();
});

test("T12 worker delivers signed Logout Tokens for RP logout and Admin session revocation", async ({
  runtime,
  browser,
  page,
  request,
}) => {
  const { clientCode, secret } = await createClient(page, runtime);
  const issuer = `${runtime.origin}/oidc`;
  const jwks = await request.get("/oidc/jwks");
  expect(jwks.status()).toBe(200);
  const { keys } = await jwks.json();
  const rp = await browser.newPage({ baseURL: runtime.origin });
  async function deliveries() {
    const response = await request.get(`${runtime.stubsOrigin}/_stubs/backchannel-logouts`, {
      headers: { Authorization: `Bearer ${runtime.stubsToken}` },
    });
    expect(response.status()).toBe(200);
    return response.json();
  }
  let previousSid: string | undefined;
  for (const trigger of ["rp", "admin"]) {
    const { idToken, nonce, accessToken } = await login(rp, runtime, clientCode, secret);
    const { claims } = verifySignedJwt(idToken, keys);
    expect(claims).toMatchObject({
      iss: issuer,
      aud: clientCode,
      sub: runtime.references.adminSubjectIdentifier,
      nonce,
      sid: expect.stringMatching(/^sid_[\w-]{43}$/u),
    });
    expect(claims.sid).not.toBe(previousSid);
    previousSid = claims.sid;
    if (trigger === "rp") {
      const response = await rp.request.get("/oidc/session/end", {
        params: { id_token_hint: idToken },
        maxRedirects: 0,
      });
      expect(response.status()).toBe(303);
    } else {
      const inventory = await callAdminTrpcQuery(page.request, "admin.sessionManagement.listSessions", {
        conditions: { kind: "clientSession" },
        pageNum: 1,
        pageSize: 100,
      });
      const ids = inventory.result.flatMap(({ record }) =>
        record.kind === "clientSession" && record.clientId === clientCode ? [record.clientSessionId] : [],
      );
      const [clientSessionId] = ids;
      if (!clientSessionId || ids.length !== 1) throw new Error("Expected one active RP session");
      const result = await callAdminTrpcMutation(page.request, "admin.sessionManagement.revokeSessions", {
        target: { type: "clientSession", clientSessionId },
      });
      expect(result.result.sessions.clientSessionsTerminated).toBe(1);
    }
    const userInfo = await request.get("/oidc/me", { headers: { Authorization: `Bearer ${accessToken}` } });
    expect(userInfo.status()).toBe(401);
    const count = trigger === "rp" ? 1 : 2;
    await expect.poll(async () => (await deliveries()).length).toBe(count);
    const delivery = (await deliveries())[count - 1];
    expect(delivery.contentType).toBe("application/x-www-form-urlencoded");
    const logout = verifySignedJwt(delivery.logoutToken, keys);
    expect(logout.typ).toBe("logout+jwt");
    expect(logout.claims).toEqual({
      iss: issuer,
      aud: clientCode,
      sub: claims.sub,
      sid: claims.sid,
      iat: expect.any(Number),
      exp: logout.claims.iat + 120,
      jti: expect.any(String),
      events: { "http://schemas.openid.net/event/backchannel-logout": {} },
    });
    expect(Number.isSafeInteger(logout.claims.iat)).toBe(true);
    expect(logout.claims.exp).toBeGreaterThan(Date.now() / 1000);
    expect(logout.claims).not.toHaveProperty("nonce");
  }
  await rp.close();
});
