import { Buffer } from "node:buffer";
import { expect } from "@playwright/test";
import {
  expectRpcMutationResult,
  isSuccessfulRpcResponse,
  loginToAdmin,
  openClientSection,
  readClientSsoDetail,
  runClientProtocolLifecycleAction,
  saveUnchangedClientProtocolConfiguration,
  updateClientStatus,
} from "../../src/journeys/admin-client-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";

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
  const actualRedirectUri = customSsoRedirectUri.replace(/\/\*$/u, "/callback");
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  await updateClientStatus(page, customSsoClientCode, "维护中");
  await openClientSection(page, customSsoClientCode, "custom-sso");
  expect(await readClientSsoDetail(page, customSsoClientCode)).toMatchObject({ ssoEnabled: false, ssoConfig: null });
  await page.getByLabel("SSO 协议", { exact: true }).click();
  await page.getByTitle("Custom SSO", { exact: true }).click();
  await page.getByLabel("回调类型", { exact: true }).click();
  await page.getByTitle("托管回调", { exact: true }).click();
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
  await expectRpcMutationResult(
    await configureResponse,
    "admin.clientSso.selectProtocol",
    true,
    expect.objectContaining({
      ssoConfig: expect.objectContaining({ callbackType: "managed" }),
    }),
  );
  await saveUnchangedClientProtocolConfiguration(page, customSsoClientCode, "custom-sso", false);
  await runClientProtocolLifecycleAction(page, "启用");
  const authorize = new URL("/sso/authorize", origin);
  authorize.search = new URLSearchParams({
    client: customSsoClientCode,
    redirectUrl: actualRedirectUri,
    state: "maintenance-e2e",
  }).toString();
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
  await page.goto(authorize.href);
  const callback = new URL(page.url());
  expect(callback.pathname).toBe("/e2e/custom-sso/callback");
  const localSession = callback.searchParams.get("token");
  expect(localSession).toEqual(expect.any(String));

  const userInfoRequest = (path = "/api/iam/sso/user-info") =>
    context.request.get(new URL(path, origin).href, {
      headers: {
        Authorization: String(localSession),
        Client: encodeURIComponent(customSsoClientCode),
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
    Authorization: String(localSession),
    Client: encodeURIComponent(customSsoClientCode),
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

  await updateClientStatus(page, customSsoClientCode, "维护中");
  await openClientSection(page, customSsoClientCode, "custom-sso");
  await runClientProtocolLifecycleAction(page, "禁用");
  await runClientProtocolLifecycleAction(page, "启用");
  await updateClientStatus(page, customSsoClientCode, "正常");
  const enabledAgainUserInfo = await userInfoRequest();
  expect(enabledAgainUserInfo.status()).toBe(200);

  const adminHeaders = { Client: encodeURIComponent(adminClientCode) };
  const inventoryResponse = await context.request.post(`${origin}/api/iam/admin/session-management/sessions/search`, {
    headers: adminHeaders,
    data: { conditions: { kind: "clientSession" }, pageNum: 1, pageSize: 100 },
  });
  expect(inventoryResponse.status()).toBe(200);
  const inventory = await inventoryResponse.json();
  expect(inventory.data.total).toBeLessThanOrEqual(100);
  const targets = inventory.data.result.flatMap(
    (item: { record?: { kind: string; clientId?: string; identity: unknown } }) =>
      item.record?.kind === "clientSession" && item.record.clientId === customSsoClientCode
        ? [item.record.identity]
        : [],
  );
  expect(targets.length).toBeGreaterThan(0);
  const revokeResponse = await context.request.post(`${origin}/api/iam/admin/session-management/sessions/revoke`, {
    headers: adminHeaders,
    data: { target: { type: "captured", targets } },
  });
  expect(revokeResponse.status()).toBe(200);
  expect(await revokeResponse.json()).toMatchObject({
    data: {
      changed: true,
      result: {
        sessions: {
          userSessionsTerminated: 0,
          clientSessionsTerminated: targets.length,
          failed: 0,
          unknown: 0,
        },
      },
    },
  });
  const revokedUserInfo = await userInfoRequest();
  expect(revokedUserInfo.status()).toBe(401);

  await page.goto(authorize.href);
  const renewedCallback = new URL(page.url());
  expect(renewedCallback.pathname).toBe("/e2e/custom-sso/callback");
  const renewedLocalSession = renewedCallback.searchParams.get("token");
  expect(renewedLocalSession).toEqual(expect.any(String));
  expect(renewedLocalSession).not.toBe(localSession);
  const renewedUserInfo = await context.request.get(`${origin}/api/iam/sso/user-info`, {
    headers: {
      Authorization: String(renewedLocalSession),
      Client: encodeURIComponent(customSsoClientCode),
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
      callbackType: "managed",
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

  const headers = { Client: adminClientCode };
  const client = await page.request.get(`/api/iam/admin/clients/${internalClientCode}`, { headers });
  expect(client.status()).toBe(200);
  const {
    data: { id: clientId },
  } = await client.json();
  const now = Date.now();
  const created = await page.request.post("/api/iam/admin/delegations", {
    headers,
    data: {
      clientId,
      delegatorUsername: adminUsername,
      delegateeUsername,
      orgCode: organizationCode,
      startTime: new Date(now - 60_000).toISOString(),
      endTime: new Date(now + 3_600_000).toISOString(),
    },
  });
  expect(created.status()).toBe(200);
  expect(await created.json()).toMatchObject({ data: { changed: true } });

  const resolved = await request.post("/api/iam/internal/delegations/resolve", {
    headers: { apikey: internalApiKey },
    data: { usernames: [adminUsername], orgCode: organizationCode },
  });
  expect(resolved.status()).toBe(200);
  expect(await resolved.json()).toMatchObject({ data: [{ username: adminUsername, delegateeUsername }] });
});
