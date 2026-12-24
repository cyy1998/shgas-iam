import {
  EmploymentStatus,
  OrganizationResponsibilityAssignmentStatus,
  OrganizationType,
  PositionStatus,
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
  await page.getByLabel("搜索组织名称或编码").fill(orgCode);
  await page.getByRole("listitem").filter({ hasText: orgCode }).click();
  const remove = page.getByRole("button", { name: /^删\s*除$/ });
  await expect(remove).toBeEnabled();
  await remove.click();
  await expect(dialog).toContainText("任职");
  await expect(dialog).toContainText("任命");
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

  await expect.poll(publishedOrganization).toBe(0);
  await page.goto("/iam-admin/positions");
  const positionRow = page.getByRole("row").filter({ hasText: posCode });
  await positionRow.getByRole("button", { name: /删\s*除/ }).click();
  await expect(dialog).toContainText("将结束 1 条任职");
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
  await confirm.click();
  await expect(dialog).toBeHidden();
  await expect(positionRow).toHaveCount(0);
  expect(await readEmployment(added.result.id)).toMatchObject({ status: EmploymentStatus.Disable });
  expect(await readEmployment(outside.result.id)).toMatchObject({ status: EmploymentStatus.Disable });
});
