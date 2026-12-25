import {
  ClientDelegationStatus,
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleStatus,
} from "@iam/contracts-core";
import { expect } from "@playwright/test";
import { callAdminTrpcMutation, callAdminTrpcQuery } from "../../src/admin-rpc";
import { loginToAdmin } from "../../src/journeys/admin-client-journey.ts";
import { test } from "../../src/runtime/e2e-test.ts";

test("deleting a department ends its appointments but preserves an outside holder until their position is deleted", async ({
  page,
  runtime,
}) => {
  const { origin, adminPassword, references } = runtime;
  const { adminUsername, organizationCode, delegateeUsername, positionCode } = references;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });

  const orgCode = "DELETE-DEPT";
  const posCode = "DELETE-POS";
  const request = page.request;
  await callAdminTrpcMutation(request, "admin.organization.create", {
    orgCode,
    orgName: "临时客服组",
    orgType: OrganizationType.Department,
    parentCode: organizationCode,
  });
  await callAdminTrpcMutation(request, "admin.position.create", {
    posCode,
    posName: "临时客服专员",
    status: PositionStatus.Enable,
  });
  const inside = await callAdminTrpcMutation(request, "admin.employment.create", {
    username: delegateeUsername,
    orgCode,
    posCode: positionCode,
  });
  const outside = await callAdminTrpcMutation(request, "admin.employment.create", {
    username: delegateeUsername,
    orgCode: organizationCode,
    posCode,
  });
  const appointment = await callAdminTrpcMutation(request, "admin.organizationResponsibility.createAssignment", {
    orgCode,
    employmentId: outside.result.id,
    typeCode: "head",
  });
  const clientCode = `${references.customSsoClientCode}-business`;
  const clients = await callAdminTrpcQuery(request, "admin.delegation.selectClients", {
    purpose: "create",
    search: clientCode,
  });
  const client = clients.find((item) => item.clientCode === clientCode);
  if (!client) throw new Error("Missing delegation client");
  const delegation = await callAdminTrpcMutation(request, "admin.delegation.create", {
    clientId: client.id,
    orgCode,
    delegatorUsername: adminUsername,
    delegateeUsername,
    startTime: "2020-01-01T00:00:00Z",
    endTime: "2020-02-01T00:00:00Z",
  });

  async function publishedOrganization() {
    const response = await request.post("/api/iam/internal/organizations/search-dsl", {
      headers: { apikey: runtime.internalApiKey },
      data: { filter: { field: "code", op: "eq", value: orgCode } },
    });
    expect(response.status()).toBe(200);
    return (await response.json()).data.total;
  }
  const readEmployment = (id: number) => callAdminTrpcQuery(request, "admin.employment.detail", { id });
  const dialog = page.getByRole("dialog");
  const confirm = dialog.getByRole("button", { name: /结束.*删除/ });
  await expect.poll(publishedOrganization).toBe(1);
  await page.goto("/iam-admin/organizations");
  await page.getByLabel("搜索组织名称或编码").fill(organizationCode);
  await page.getByRole("listitem").filter({ hasText: organizationCode }).click();
  const remove = page.getByRole("button", { name: /^删\s*除$/ });
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(dialog.getByRole("button", { name: "查看下级组织" })).toBeVisible();
  await expect(confirm).toHaveCount(0);
  await dialog.getByRole("button", { name: "查看下级组织" }).click();
  await page.getByRole("row").filter({ hasText: orgCode }).getByRole("button", { name: orgCode }).click();
  await expect(page.getByRole("heading", { name: /临时客服组/ })).toBeVisible();
  await remove.click();
  await expect(dialog).toContainText("任职");
  await expect(dialog).toContainText("任命");
  await expect(dialog).toContainText("1 条应用委托");
  await expect(dialog).toContainText("已到期");
  await dialog.getByRole("button", { name: /取\s*消/ }).click();
  await expect(dialog).toBeHidden();
  expect(await readEmployment(inside.result.id)).toMatchObject({ status: EmploymentStatus.Enable });
  await expect(remove).toBeEnabled();
  await remove.click();
  await confirm.click();
  await expect(dialog).toBeHidden();
  expect(await readEmployment(inside.result.id)).toMatchObject({ status: EmploymentStatus.Disable });
  expect(await readEmployment(outside.result.id)).toMatchObject({ status: EmploymentStatus.Enable });
  expect(
    await callAdminTrpcQuery(request, "admin.organizationResponsibility.detailAssignment", {
      id: appointment.result.id,
    }),
  ).toMatchObject({
    status: OrganizationResponsibilityAssignmentStatus.Disable,
  });

  expect(await callAdminTrpcQuery(request, "admin.delegation.search", { clientIds: [client.id] })).toMatchObject([
    { id: delegation.result.id, status: ClientDelegationStatus.Disable },
  ]);
  await expect.poll(publishedOrganization).toBe(0);
  await page.goto("/iam-admin/positions");
  const positionRow = page.getByRole("row").filter({ hasText: posCode });
  await positionRow.getByRole("button", { name: /删\s*除/ }).click();
  await expect(dialog).toContainText("将结束 1 条任职");
  await expect(dialog).not.toContainText("你本人的任职");
  const added = await callAdminTrpcMutation(request, "admin.employment.create", {
    username: adminUsername,
    orgCode: organizationCode,
    posCode,
    startTime: "2099-01-01",
  });
  await confirm.click();
  const retry = dialog.getByRole("button", { name: "重新预览" });
  await expect(retry).toBeVisible();
  await expect(confirm).toHaveCount(0);
  expect(await readEmployment(outside.result.id)).toMatchObject({ status: EmploymentStatus.Enable });
  expect(await readEmployment(added.result.id)).toMatchObject({ status: EmploymentStatus.Pending });
  await retry.click();
  await expect(dialog).toContainText("将结束 2 条任职");
  await expect(dialog).toContainText("待生效");
  await expect(dialog).toContainText("你本人的任职也会结束");
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(positionRow).toHaveCount(0);
  expect(await readEmployment(added.result.id)).toMatchObject({ status: EmploymentStatus.Disable });
  expect(await readEmployment(outside.result.id)).toMatchObject({ status: EmploymentStatus.Disable });
});

test("a vacant position only needs a simple confirmation", async ({ page, runtime }) => {
  const {
    adminPassword,
    origin,
    references: { adminUsername },
  } = runtime;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });
  const posCode = "VACANT-POS";
  await callAdminTrpcMutation(page.request, "admin.position.create", {
    posCode,
    posName: "空缺岗位",
    status: PositionStatus.Enable,
  });
  await page.goto("/iam-admin/positions");
  const row = page.getByRole("row").filter({ hasText: posCode });
  await row.getByRole("button", { name: /删\s*除/ }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("确认删除该岗位");
  await expect(dialog.getByRole("button", { name: /结束.*删除/ })).toHaveCount(0);
  await dialog.getByRole("button", { name: /确\s*定/ }).click();
  await expect(dialog).toBeHidden();
  await expect(row).toHaveCount(0);
});

test("an HR administrator cannot inspect or confirm a cross-scope appointment", async ({ page, browser, runtime }) => {
  const { origin, adminPassword, references } = runtime;
  const { adminUsername, delegateeUsername, adminClientCode, organizationCode, positionCode } = references;
  await loginToAdmin({ adminPassword, adminUsername, origin, page });
  const request = page.request;
  const orgCode = "HR-LEAF";
  await callAdminTrpcMutation(request, "admin.organization.create", {
    orgCode,
    orgName: "HR 范围内部门",
    parentCode: organizationCode,
    orgType: OrganizationType.Department,
  });
  await callAdminTrpcMutation(request, "admin.organization.create", {
    orgCode: "EXTERNAL-ROOT",
    orgName: "范围外单位",
    orgType: OrganizationType.Company,
  });
  const outside = await callAdminTrpcMutation(request, "admin.employment.create", {
    username: adminUsername,
    orgCode: "EXTERNAL-ROOT",
    posCode: positionCode,
  });
  await callAdminTrpcMutation(request, "admin.organizationResponsibility.createAssignment", {
    orgCode,
    employmentId: outside.result.id,
    typeCode: "head",
  });
  const hr = await callAdminTrpcMutation(request, "admin.employment.create", {
    username: delegateeUsername,
    orgCode: organizationCode,
    posCode: positionCode,
  });
  const roleCode = "iam:hr-admin";
  await callAdminTrpcMutation(request, "admin.role.create", {
    clientCode: adminClientCode,
    roleCode,
    roleName: "人事管理",
    status: RoleStatus.Enable,
  });
  const grant = await request.post("/api/iam/rpc/admin.role.assignments.create", {
    headers: { Client: adminClientCode },
    data: { roleCode, data: { targetType: RoleAssignmentTargetType.Employment, employmentId: hr.result.id } },
  });
  await expect(grant).toBeOK();
  const hrPage = await browser.newPage({ baseURL: origin });
  try {
    await loginToAdmin({ adminPassword, adminUsername: delegateeUsername, origin, page: hrPage });
    await hrPage.goto("/iam-admin/organizations");
    await hrPage.getByLabel("搜索组织名称或编码").fill(orgCode);
    await hrPage.getByRole("listitem").filter({ hasText: orgCode }).click();
    await hrPage.getByRole("button", { name: /^删\s*除$/ }).click();
    const dialog = hrPage.getByRole("dialog");
    await expect(dialog).toContainText("请联系完整管理员");
    await expect(dialog).not.toContainText(adminUsername);
    await expect(dialog).not.toContainText("范围外单位");
    await expect(dialog.getByRole("button", { name: /结束.*删除|确\s*定/ })).toHaveCount(0);
  } finally {
    await hrPage.close();
  }
});
