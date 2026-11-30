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
import {
  createHeadResponsibility,
  customSsoProfileHasResponsibility,
  expectInternalResponsibilityDsl,
  waitForInternalResponsibility,
} from "../../src/journeys/responsibility-journey.ts";
import {
  expectInternalUserDocumentSearchMatrix,
  expectUserSearchDelegationResolution,
} from "../../src/journeys/user-document-search-journey.ts";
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
  const internalApiKey = runtime.internalApiKey;
  const internalClientCode = runtime.references.internalClientCode;
  const adminClientCode = runtime.references.adminClientCode;
  const adminRoleCode = runtime.references.adminRoleCode;
  const hrAdminRoleCode = runtime.references.hrAdminRoleCode;
  const delegateeUsername = runtime.references.delegateeUsername;
  const disabledUsername = runtime.references.disabledUsername;
  const hrAdminUsername = runtime.references.hrAdminUsername;
  const noScopeHrAdminUsername = runtime.references.noScopeHrAdminUsername;
  const organizationCode = runtime.references.organizationCode;
  const pausedUsername = runtime.references.pausedUsername;
  const positionCode = runtime.references.positionCode;
  const responsibilityTargetOrganizationCode = runtime.references.responsibilityTargetOrganizationCode;
  const responsibilityHolderPositionCode = runtime.references.responsibilityHolderPositionCode;
  const actualRedirectUri = customSsoRedirectUri.replace(/\/\*$/u, "/callback");
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  await createHeadResponsibility({
    adminUsername,
    origin,
    page,
    positionCode: responsibilityHolderPositionCode,
    targetOrganizationCode: responsibilityTargetOrganizationCode,
  });
  await waitForInternalResponsibility({
    adminUsername,
    expected: true,
    internalApiKey,
    origin,
    positionCode: responsibilityHolderPositionCode,
    request: context.request,
    targetOrganizationCode: responsibilityTargetOrganizationCode,
  });
  await expectInternalResponsibilityDsl({
    adminUsername,
    internalApiKey,
    origin,
    positionCode: responsibilityHolderPositionCode,
    request: context.request,
    targetOrganizationCode: responsibilityTargetOrganizationCode,
  });
  await expectInternalUserDocumentSearchMatrix({
    adminRoleCode,
    adminUsername,
    delegateeUsername,
    disabledUsername,
    hrAdminUsername,
    hrAdminRoleCode,
    internalApiKey,
    noScopeHrAdminUsername,
    organizationCode,
    origin,
    pausedUsername,
    positionCode,
    request: context.request,
    responsibilityHolderPositionCode,
  });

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

  const configuration = await context.request.get(`${origin}/sso/.well-known/authentication-configuration`, {
    headers: { "X-IAM-Entry-Network": "external" },
  });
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
  expect(
    customSsoProfileHasResponsibility(initialUserInfoBody, {
      positionCode: responsibilityHolderPositionCode,
      targetOrganizationCode: responsibilityTargetOrganizationCode,
    }),
  ).toBe(true);
  await expectUserSearchDelegationResolution({
    adminPassword,
    adminClientCode,
    adminUsername,
    hrAdminUsername,
    internalClientCode,
    page,
    delegateeUsername,
    internalApiKey,
    organizationCode,
    origin,
    request: context.request,
  });
  expect(JSON.stringify(initialUserInfoBody.data.authorization)).not.toContain("responsibilit");

  const authzHeaders = {
    Authorization: String(localSession),
    Client: encodeURIComponent(customSsoClientCode),
    "X-Forwarded-Uri": "/e2e/responsibility-acceptance",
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
  expect(
    customSsoProfileHasResponsibility(await renewedUserInfo.json(), {
      positionCode: responsibilityHolderPositionCode,
      targetOrganizationCode: responsibilityTargetOrganizationCode,
    }),
  ).toBe(true);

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
