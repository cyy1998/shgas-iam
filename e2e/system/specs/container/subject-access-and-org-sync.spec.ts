import { OrganizationType, UserStatus } from "@iam/contracts-core";
import { expect } from "@playwright/test";
import { loginToAdmin } from "../../src/journeys/admin-client-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";

test("SSO rejects an existing Custom SSO session after Admin disables its subject", async ({
  browser,
  page,
  request,
  runtime,
}) => {
  const { origin, adminPassword, references } = runtime;
  const { adminClientCode, adminUsername, customSsoClientCode, delegateeSubjectIdentifier, delegateeUsername } =
    references;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  const client = `${customSsoClientCode}-dual`;
  const callback = new URL("/e2e/custom-sso/callback", origin);
  const authorize = new URL("/sso/authorize", origin);
  authorize.search = new URLSearchParams({ client, redirectUrl: callback.href, state: "subject-access" }).toString();
  const subjectPage = await browser.newPage();
  try {
    await subjectPage.goto(authorize.href);
    await subjectPage.getByLabel("工号 / 账号").fill(delegateeUsername);
    await subjectPage.getByPlaceholder("请输入登录密码").fill(adminPassword);
    await subjectPage.getByRole("button", { name: "安全登录" }).click();
    await subjectPage.getByRole("button", { name: "跳过", exact: true }).click();
    await expect(subjectPage).toHaveURL((url) => url.origin === callback.origin && url.pathname === callback.pathname);
    const token = new URL(subjectPage.url()).searchParams.get("token");
    if (!token) throw new Error("Custom SSO callback did not issue a session");
    const userInfo = () => request.get("/api/iam/sso/user-info", { headers: { Authorization: token, Client: client } });

    const allowed = await userInfo();
    expect(allowed.status()).toBe(200);
    expect(await allowed.json()).toMatchObject({ data: { subjectIdentifier: delegateeSubjectIdentifier } });

    const disabled = await page.request.patch(`/api/iam/admin/users/${delegateeUsername}/status`, {
      headers: { Client: adminClientCode },
      data: { status: UserStatus.Disable },
    });
    expect(disabled.status()).toBe(200);
    expect(await disabled.json()).toMatchObject({ data: { changed: true } });
    expect((await userInfo()).status()).toBe(401);
  } finally {
    await subjectPage.close();
  }
});

test("Worker publishes an Admin organization write to Internal organization search", async ({
  page,
  request,
  runtime,
}) => {
  const { origin, adminPassword, internalApiKey, references } = runtime;
  const { adminClientCode, adminUsername, organizationCode, runId } = references;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  const code = `E2E-SYNC-${runId}`;
  const name = "E2E Worker-published organization";
  const search = async () => {
    const response = await request.post("/api/iam/internal/organizations/search-dsl", {
      headers: { apikey: internalApiKey },
      data: { filter: { field: "code", op: "eq", value: code } },
    });
    expect(response.status()).toBe(200);
    return (await response.json()).data;
  };
  expect(await search()).toMatchObject({ total: 0 });

  const created = await page.request.post("/api/iam/admin/organizations", {
    headers: { Client: adminClientCode },
    data: { orgCode: code, orgName: name, orgType: OrganizationType.Department, parentCode: organizationCode },
  });
  expect(created.status()).toBe(200);
  expect(await created.json()).toMatchObject({ data: { changed: true } });
  await expect.poll(search).toMatchObject({ total: 1, items: [expect.objectContaining({ code, name })] });
});
