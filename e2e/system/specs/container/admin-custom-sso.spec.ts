import { Buffer } from "node:buffer";
import { expect } from "@playwright/test";
import { callAdminTrpcMutation, callAdminTrpcQuery } from "../../src/admin-rpc";
import {
  isSuccessfulRpcResponse,
  loginToAdmin,
  openClientSection,
  readClientSsoDetail,
  readRpcData,
  runClientProtocolLifecycleAction,
  saveUnchangedClientProtocolConfiguration,
  updateClientStatus,
} from "../../src/journeys/admin-client-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";

test.use({ trace: "off" });

test("Admin prepares Custom SSO in Maintenance and existing access resumes after recovery", async ({
  runtime,
  context,
  page,
}) => {
  const origin = runtime.origin;
  const adminUsername = runtime.references.adminUsername;
  const adminPassword = runtime.adminPassword;
  const customSsoClientCode = runtime.references.customSsoClientCode;
  const customSsoRedirectUri = runtime.references.customSsoRedirectUri;
  const adminClientCode = runtime.references.adminClientCode;
  const adminRpcOptions = { origin, clientCode: adminClientCode };
  const callbackEndpoint = `${origin}/e2e/custom-sso/callback`;
  const actualRedirectUri = customSsoRedirectUri.replace(/\/\*$/u, "/callback");
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  await updateClientStatus(page, customSsoClientCode, "维护中");
  await openClientSection(page, customSsoClientCode, "custom-sso");
  expect(await readClientSsoDetail(page, customSsoClientCode)).toMatchObject({ ssoEnabled: false, ssoConfig: null });
  await page.getByLabel("SSO 协议", { exact: true }).click();
  await page.getByTitle("Custom SSO", { exact: true }).click();
  await page.getByLabel("回调地址", { exact: true }).fill(callbackEndpoint);
  await page.getByLabel("回调地址", { exact: true }).press("Enter");
  await page.getByLabel("Redirect URIs", { exact: true }).fill(customSsoRedirectUri);
  await page.getByLabel("Redirect URIs", { exact: true }).press("Enter");
  for (const claim of ["profile:username", "profile:employments", "iam:authorization"]) {
    await page.getByLabel("主体披露字段", { exact: true }).fill(claim);
    await page.locator(".ant-select-dropdown:visible").getByTitle(claim, { exact: true }).click();
  }
  await page.getByLabel("主体披露字段", { exact: true }).press("Escape");
  const configureResponse = page.waitForResponse((response) =>
    isSuccessfulRpcResponse(response, "admin.clientSso.selectProtocol"),
  );
  await page.getByRole("button", { name: "保存协议及配置", exact: true }).click();
  const configured = await readRpcData(await configureResponse, "admin.clientSso.selectProtocol");
  expect(configured).toMatchObject({ changed: true, ssoConfig: { callbackEndpoints: [callbackEndpoint] } });
  if (!configured || typeof configured !== "object" || !("issuedSecret" in configured))
    throw new Error("Missing SSO issuance result");
  const credential = configured.issuedSecret;
  if (
    !credential ||
    typeof credential !== "object" ||
    !("secret" in credential) ||
    typeof credential.secret !== "string"
  )
    throw new Error("Custom SSO configuration did not provision a Secret");
  const plaintext = page.getByRole("region", { name: "新 SSO Secret 明文" });
  await expect(plaintext.getByText(credential.secret, { exact: true })).toBeVisible();
  await plaintext.getByRole("button", { name: "隐藏 Secret" }).click();
  const confirmation = page.getByRole("dialog", { name: "确认已保存明文？" });
  await expect(confirmation.getByRole("button", { name: "返回复制" })).toBeFocused();
  await confirmation.getByRole("button", { name: "已手动保存，继续" }).click();
  await expect(plaintext).toHaveCount(0);
  await saveUnchangedClientProtocolConfiguration(page, customSsoClientCode, "custom-sso", false);
  await runClientProtocolLifecycleAction(page, "启用");
  const transportClientCode = encodeURIComponent(customSsoClientCode);
  const basic = Buffer.from(`${transportClientCode}:${credential.secret}`).toString("base64");
  const authorize = new URL("/sso/authorize", origin);
  const state = "maintenance-e2e";
  authorize.search = new URLSearchParams({
    client: customSsoClientCode,
    redirectUrl: actualRedirectUri,
    state,
  }).toString();
  async function authorizeAndExchange() {
    await page.goto(authorize.href);
    const callback = new URL(page.url());
    expect(`${callback.origin}${callback.pathname}`).toBe(callbackEndpoint);
    expect(callback.searchParams.get("client")).toBe(customSsoClientCode);
    expect(callback.searchParams.get("redirectUrl")).toBe(actualRedirectUri);
    expect(callback.searchParams.get("state")).toBe(state);
    expect(callback.searchParams.has("token")).toBe(false);
    const code = callback.searchParams.get("code");
    if (!code) throw new Error("Custom SSO callback did not receive a Code");
    const response = await context.request.post(`${origin}/sso/token`, {
      headers: { Authorization: `Basic ${basic}` },
      form: { code, redirect_uri: actualRedirectUri },
    });
    expect(response.status()).toBe(200);
    const result = await response.json();
    expect(result.code).toBe(200);
    const sid: unknown = result.data?.sid;
    if (typeof sid !== "string" || sid.length === 0) throw new Error("Custom SSO exchange did not return a sid");
    return sid;
  }

  const maintenanceAuthorize = await context.request.get(authorize.href, {
    maxRedirects: 0,
  });
  expect(maintenanceAuthorize.status()).toBe(503);
  expect(await maintenanceAuthorize.json()).toMatchObject({
    code: "AUTH.MAINTENANCE",
  });
  expect(maintenanceAuthorize.headers()["set-cookie"] ?? "").not.toContain("Max-Age=0");

  const configuration = await context.request.get(`${origin}/sso/.well-known/authentication-configuration`);
  expect(configuration.status()).toBe(200);

  await updateClientStatus(page, customSsoClientCode, "正常");
  const localSession = await authorizeAndExchange();

  const userInfoRequest = (path = "/api/iam/sso/user-info") =>
    context.request.get(new URL(path, origin).href, {
      headers: {
        Authorization: localSession,
        Client: transportClientCode,
      },
    });
  const initialUserInfo = await userInfoRequest();
  expect(initialUserInfo.status()).toBe(200);
  const initialUserInfoBody = await initialUserInfo.json();
  for (const path of ["/api/iam/public/user-info", "/api/iam/public/user-info/"]) {
    const legacyUserInfo = await userInfoRequest(path);
    expect(legacyUserInfo.status()).toBe(200);
    expect(await legacyUserInfo.json()).toEqual(initialUserInfoBody);
  }
  expect(initialUserInfoBody).toMatchObject({
    data: {
      version: 5,
      profile: {
        username: adminUsername,
      },
      subjectIdentifier: expect.any(String),
    },
  });
  const authzHeaders = {
    Authorization: localSession,
    Client: transportClientCode,
    "X-Forwarded-Uri": "/e2e/custom-sso/callback",
  };
  const authzResponse = await context.request.get(`${origin}/api/iam/sso/authz`, { headers: authzHeaders });
  expect(authzResponse.status()).toBe(200);
  const authzBody = (await authzResponse.json()) as { data: string };
  expect(authzResponse.headers()["x-user-info"]).toBe(authzBody.data);
  for (const path of ["/api/iam/auth/authz", "/api/iam/auth/authz/"]) {
    const legacyAuthz = await context.request.get(new URL(path, origin).href, { headers: authzHeaders });
    expect(legacyAuthz.status()).toBe(200);
    expect(await legacyAuthz.json()).toEqual(authzBody);
    expect(legacyAuthz.headers()["x-user-info"]).toBe(authzBody.data);
  }
  const gatewaySubject = Buffer.from(authzBody.data, "base64").toString("utf8");
  expect(gatewaySubject).not.toMatch(/responsibilit|employment|authorization/iu);

  await updateClientStatus(page, customSsoClientCode, "维护中");
  const maintenanceUserInfo = await userInfoRequest();
  expect(maintenanceUserInfo.status()).toBe(503);
  expect(await maintenanceUserInfo.json()).toMatchObject({
    code: "AUTH.MAINTENANCE",
  });
  expect(maintenanceUserInfo.headers()["set-cookie"] ?? "").not.toContain("Max-Age=0");

  await updateClientStatus(page, customSsoClientCode, "正常");
  const recoveredUserInfo = await userInfoRequest();
  expect(recoveredUserInfo.status()).toBe(200);
  expect(await recoveredUserInfo.json()).toMatchObject({
    data: {
      profile: { username: adminUsername },
      subjectIdentifier: expect.any(String),
    },
  });

  await openClientSection(page, customSsoClientCode, "custom-sso");
  await runClientProtocolLifecycleAction(page, "禁用");
  const disabledAuthorize = await context.request.get(authorize.href, { maxRedirects: 0 });
  expect(disabledAuthorize.status()).toBe(400);
  expect(await disabledAuthorize.json()).toMatchObject({ code: "SSO.INVALID_CLIENT" });
  await runClientProtocolLifecycleAction(page, "启用");
  const enabledAgainUserInfo = await userInfoRequest();
  expect(enabledAgainUserInfo.status()).toBe(200);

  const inventory = await callAdminTrpcQuery(
    context.request,
    "admin.sessionManagement.listSessions",
    {
      conditions: { kind: "clientSession" },
      pageNum: 1,
      pageSize: 100,
    },
    adminRpcOptions,
  );
  expect(inventory.total).toBeLessThanOrEqual(100);
  const clientSessionIds = inventory.result.flatMap(({ record }) =>
    record.kind === "clientSession" && record.clientId === customSsoClientCode ? [record.clientSessionId] : [],
  );
  expect(clientSessionIds.length).toBeGreaterThan(0);
  for (const clientSessionId of clientSessionIds) {
    const revoked = await callAdminTrpcMutation(
      context.request,
      "admin.sessionManagement.revokeSessions",
      { target: { type: "clientSession", clientSessionId } },
      adminRpcOptions,
    );
    expect(revoked).toMatchObject({
      changed: true,
      result: { sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 1, excluded: 0 } },
    });
  }
  const revokedUserInfo = await userInfoRequest();
  expect(revokedUserInfo.status()).toBe(401);

  const renewedLocalSession = await authorizeAndExchange();
  expect(renewedLocalSession).not.toBe(localSession);
  const renewedUserInfo = await context.request.get(`${origin}/api/iam/sso/user-info`, {
    headers: {
      Authorization: renewedLocalSession,
      Client: transportClientCode,
    },
  });
  expect(renewedUserInfo.status()).toBe(200);
  expect(await renewedUserInfo.json()).toMatchObject({
    data: { profile: { username: adminUsername } },
  });

  expect(await readClientSsoDetail(page, customSsoClientCode)).toMatchObject({
    ssoEnabled: true,
    ssoConfig: {
      protocol: "custom-sso",
      callbackEndpoints: [callbackEndpoint],
      validRedirectUrls: [customSsoRedirectUri],
      subjectClaims: expect.arrayContaining(["profile:username", "profile:employments", "iam:authorization"]),
    },
  });
});

test("Admin creates a delegation that its Internal Client resolves through APISIX", async ({
  page,
  request,
  runtime,
}) => {
  const { origin, adminPassword, internalApiKey, references } = runtime;
  const { adminClientCode, adminUsername, delegateeUsername, internalClientCode, organizationCode } = references;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  const { id: clientId } = await callAdminTrpcQuery(
    page.request,
    "admin.client.detail",
    {
      clientCode: internalClientCode,
    },
    { clientCode: adminClientCode },
  );
  const now = Date.now();
  const created = await callAdminTrpcMutation(
    page.request,
    "admin.delegation.create",
    {
      clientId,
      delegatorUsername: adminUsername,
      delegateeUsername,
      orgCode: organizationCode,
      startTime: new Date(now - 60_000).toISOString(),
      endTime: new Date(now + 3_600_000).toISOString(),
    },
    { clientCode: adminClientCode },
  );
  expect(created).toMatchObject({ changed: true });

  const resolved = await request.post("/api/iam/internal/delegations/resolve", {
    headers: { apikey: internalApiKey },
    data: { usernames: [adminUsername], orgCode: organizationCode },
  });
  expect(resolved.status()).toBe(200);
  expect(await resolved.json()).toMatchObject({ data: [{ username: adminUsername, delegateeUsername }] });
});
