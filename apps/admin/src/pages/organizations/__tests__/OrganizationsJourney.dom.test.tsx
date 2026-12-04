import OrganizationsPage from "@admin/pages/organizations";
import { OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { message } from "antd";
import { expect, it } from "vitest";
import { confirmModal, fillField, findModal, selectAntdOption } from "~admin/test/mocks/factories";
import { adminCapabilitySummary, currentAdminUser, hrAdminCapabilitySummary } from "~admin/test/mocks/fixtures";
import {
  mockAdminRpc,
  mockCurrentAdminUser,
  mutationCommitted,
  type RpcResolvers,
  rpcFailure,
} from "~admin/test/mocks/rpc";
import { mockScopedManagement, scopedOrganizationRoots } from "~admin/test/mocks/scoped-management";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();

const path = "/iam-admin/organizations";
const root = scopedOrganizationRoots[0];

function organizationDetail(changeStatus: boolean) {
  return {
    ...root,
    businessParentId: -1,
    path: `/${root.id}`,
    isVirtual: false,
    isEntity: true,
    isDelete: false,
    parentCode: null,
    parentName: null,
    statusText: "正常",
    childrenCount: 0,
    employmentCount: 1,
    createTime: "2026-08-20T00:00:00.000Z",
    updateTime: "2026-08-20T00:00:00.000Z",
    allowedActions: {
      createChild: { allowed: true, reason: null },
      edit: { allowed: true, reason: null },
      changeStatus: changeStatus
        ? { allowed: true, reason: null }
        : { allowed: false, reason: "INTEGRITY_GUARD_BLOCKED" },
      delete: { allowed: false, reason: "INTEGRITY_GUARD_BLOCKED" },
    },
  };
}

function children(parentOrgCode: string | null | undefined) {
  const result = parentOrgCode ? [] : scopedOrganizationRoots;
  return { result, total: result.length, pageNum: 1, pageSize: 50, pages: result.length ? 1 : 0 };
}

it("warns about the subtree check and retains detail after a 409 for open responsibility assignments", async () => {
  const blocker = "该组织层级内存在开放责任任命，无法暂停、停用或删除";
  const rpc = mockScopedManagement({
    "admin.authorization.capabilitySummary": () => adminCapabilitySummary,
    "admin.organization.children": ({ parentOrgCode }) => children(parentOrgCode),
    "admin.organization.detail": () => organizationDetail(true),
    "admin.organization.updateStatus": () =>
      rpcFailure(409, DirectoryErrorCode.OrganizationHasOpenResponsibilityAssignment, blocker),
  });
  server.use(mockCurrentAdminUser(currentAdminUser));
  const { user } = renderAdminApp(path);
  await user.click(await screen.findByText("授权根 A", { exact: true }));
  await user.click(await screen.findByRole("button", { name: /状\s*态/ }));
  await user.click(await screen.findByText(/切为.*暂停/));
  const confirm = await screen.findByRole("button", { name: "确认变更" });
  expect(screen.getByText(/服务端将检查该组织及全部下级组织/)).toBeInTheDocument();
  expect(rpc.collectMutationRequests()).toEqual([]);
  await user.click(confirm);
  expect(await screen.findByText(blocker)).toBeVisible();
  expect(screen.queryByText("状态已更新")).not.toBeInTheDocument();
  expect(screen.getByRole("tab", { name: "责任任命" })).toBeVisible();
  expect(rpc.collectMutationRequests().map(({ procedure }) => procedure)).toEqual(["admin.organization.updateStatus"]);
});

it("shows granted roots and disables status changes in the HR edit dialog", async () => {
  const rpc = mockScopedManagement({
    "admin.organization.update": () => done,
    "admin.organization.children": ({ parentOrgCode }) => children(parentOrgCode),
    "admin.authorization.capabilitySummary": () => ({
      ...hrAdminCapabilitySummary,
      visibleModules: hrAdminCapabilitySummary.visibleModules.filter(
        (module) => module !== "organizationResponsibility",
      ),
    }),
    "admin.organization.detail": () => {
      const detail = organizationDetail(false);
      return {
        ...detail,
        allowedActions: {
          ...detail.allowedActions,
          createChild: { allowed: false, reason: "RESOURCE_STATE_NOT_ACTIONABLE" },
          changeStatus: { allowed: false, reason: "UNMANAGEABLE_RESPONSIBILITY_BLOCKED" },
        },
      };
    },
  });
  const { user } = renderAdminApp(path);
  const firstRoot = await screen.findByText("授权根 A", { exact: true });
  expect(screen.getByText("授权根 B", { exact: true })).toBeVisible();
  expect(screen.queryByText("范围外根")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /新建根组织/ })).not.toBeInTheDocument();
  await user.click(firstRoot);
  expect(await screen.findByRole("button", { name: /下级组织/ })).toBeDisabled();
  expect(screen.queryByRole("tab", { name: "责任任命" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: /状\s*态/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /删\s*除/ })).toBeDisabled();
  await user.hover(screen.getByRole("button", { name: /状\s*态/ }));
  expect(await screen.findByText("存在当前管理员不可管理的开放责任任命，请联系完整管理员处理")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByLabelText(/^状态/)).toBeDisabled();
  fillField(dialog.getByRole("textbox", { name: "组织名称" }), "范围内重命名");
  await user.click(dialog.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
    { orgCode: root.orgCode, data: { orgName: "范围内重命名", orgType: OrganizationType.Company } },
  ]);
});

const done = { changed: true, result: null };
const organization = {
  ...organizationDetail(true),
  allowedActions: {
    ...organizationDetail(true).allowedActions,
    delete: { allowed: true, reason: null } as const,
  },
};
const costCenter = {
  entityType: "organization",
  code: "cost_center",
  displayName: "成本中心",
  valueType: "text",
  description: null,
  orderNum: 0,
  enabled: true,
  options: [],
} as const;

async function mountOrganization(overrides: RpcResolvers) {
  const rpc = mockAdminRpc({
    "admin.organization.detail": () => organization,
    "admin.organization.children": ({ parentOrgCode }) => children(parentOrgCode),
    "admin.organization.selector": () => [{ ...root, fullPath: [root] }],
    ...overrides,
  });
  server.use(rpc.handler);
  const view = render(<OrganizationsPage />);
  fireEvent.click(await screen.findByText("(ROOT-A)"));
  await screen.findByRole("button", { name: /编\s*辑/ });
  return {
    ...view,
    inputs: (action: string) => rpc.requests.filter(({ procedure }) => procedure === action).map(({ input }) => input),
  };
}

async function editOrganization() {
  fireEvent.click(await screen.findByRole("button", { name: /编\s*辑/ }));
  return findModal("编辑组织");
}

it("creates with a configured attribute, then clears the persisted value", async () => {
  let defined = false;
  let value: string | null = null;
  const { user, inputs } = await mountOrganization({
    "admin.organization.selector": () => [
      {
        ...root,
        fullPath: [{ orgCode: "GROUP", orgName: "集团" }, { orgCode: "COMPANY", orgName: "公司" }, root],
      },
    ],
    "admin.customAttribute.list": () => (defined ? [costCenter] : []),
    "admin.customAttribute.create": () => {
      defined = true;
      return { changed: true, result: costCenter };
    },
    "admin.organization.create": () => {
      value = "FIN-2";
      return { changed: true, result: organization };
    },
    "admin.organization.detail": () => ({
      ...organization,
      customAttributeDefinitions: defined ? [costCenter] : [],
      customAttributes: { cost_center: value },
    }),
    "admin.organization.update": () => {
      value = null;
      return done;
    },
  });
  expect(await screen.findByText("GROUP（集团） / COMPANY（公司） / ROOT-A（授权根 A）")).toBeVisible();
  expect(screen.queryByText("/10")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "自定义属性" }));
  const drawer = await findModal("自定义属性定义");
  fireEvent.click(await drawer.findByRole("button", { name: "新建属性定义" }));
  fillField(drawer.getByRole("textbox", { name: /属性编码/ }), costCenter.code);
  fillField(drawer.getByRole("textbox", { name: /显示名称/ }), costCenter.displayName);
  fireEvent.click(drawer.getByRole("button", { name: "保存定义" }));
  expect(await drawer.findByText(costCenter.displayName)).toBeVisible();
  expect(inputs("admin.customAttribute.create")).toMatchObject([{ entityType: "organization", code: costCenter.code }]);
  await user.click(drawer.getByRole("button", { name: "关闭" }));
  await user.click(screen.getByRole("button", { name: "新建根组织" }));
  const form = await findModal("新建根组织");
  fillField(form.getByRole("textbox", { name: "组织编码" }), "  NEW  ");
  fillField(form.getByRole("textbox", { name: "组织名称" }), "  新组织  ");
  fillField(await form.findByRole("textbox", { name: costCenter.displayName }), "FIN-2");
  await user.click(form.getByRole("combobox", { name: /^状态/ }));
  expect(screen.queryByText("暂停", { selector: ".ant-select-item-option-content" })).not.toBeInTheDocument();
  expect(screen.queryByText("停用", { selector: ".ant-select-item-option-content" })).not.toBeInTheDocument();
  await user.click(form.getByRole("textbox", { name: "组织名称" }));
  const before = inputs("admin.organization.children").length;
  fireEvent.click(form.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findByText("创建成功")).toBeVisible();
  await waitFor(() => expect(inputs("admin.organization.children").length).toBeGreaterThan(before));
  expect(inputs("admin.organization.create")).toMatchObject([
    {
      orgCode: "NEW",
      orgName: "新组织",
      status: OrganizationStatus.Enable,
      customAttributes: { cost_center: "FIN-2" },
    },
  ]);
  expect(await screen.findByText("FIN-2")).toBeVisible();
  const edit = await editOrganization();
  const field = await edit.findByRole("textbox", { name: costCenter.displayName });
  expect(field).toHaveValue("FIN-2");
  fillField(field, "");
  fireEvent.click(edit.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(inputs("admin.organization.update")).toMatchObject([{ data: { customAttributes: { cost_center: null } } }]);
});

it("keeps rejected drafts, omits untouched status and rereads committed changes", async () => {
  let attempts = 0;
  let name = root.orgName;
  let status = root.status;
  const { inputs } = await mountOrganization({
    "admin.organization.detail": () => ({ ...organization, orgName: name, status }),
    "admin.organization.update": ({ data }) => {
      attempts++;
      if (attempts === 1) return rpcFailure(404, undefined, "组织不存在");
      if (attempts === 2) return rpcFailure(409, undefined, "组织冲突");
      if (attempts === 3) return { ...done, changed: false };
      if (attempts === 4) {
        status = data.status ?? status;
        return done;
      }
      name = data.orgName ?? name;
      return mutationCommitted;
    },
  });
  expect(await screen.findByText("ROOT-A（授权根 A）")).toBeVisible();
  let form = await editOrganization();
  const save = () => fireEvent.click(form.getByRole("button", { name: /确\s*定/ }));
  for (const error of ["组织不存在", "组织冲突"]) {
    save();
    expect(await screen.findByText(error)).toBeVisible();
    expect(form.getByRole("textbox", { name: "组织名称" })).toHaveValue(name);
    expect(inputs("admin.organization.detail")).toHaveLength(1);
  }
  save();
  expect(await screen.findByText("无需修改")).toBeVisible();
  await waitFor(() => expect(inputs("admin.organization.detail")).toHaveLength(2));
  const input = { orgCode: root.orgCode, data: { orgName: root.orgName, orgType: root.orgType } };
  expect(inputs("admin.organization.update")).toEqual([input, input, input]);
  form = await editOrganization();
  await selectAntdOption(form.getByRole("combobox", { name: /^状态/ }), "暂停");
  save();
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(inputs("admin.organization.update").at(-1)).toMatchObject({ data: { status: OrganizationStatus.Pause } });
  await waitFor(() => expect(inputs("admin.organization.detail")).toHaveLength(3));
  form = await editOrganization();
  fillField(form.getByRole("textbox", { name: "组织名称" }), "  已提交的组织名称  ");
  save();
  expect(await screen.findByText(/操作已生效，但后续处理失败/)).toBeVisible();
  expect((await screen.findAllByText("已提交的组织名称"))[0]).toBeVisible();
  expect(inputs("admin.organization.detail")).toHaveLength(4);
  expect(inputs("admin.organization.update").at(-1)).toEqual({
    ...input,
    data: { ...input.data, orgName: "已提交的组织名称" },
  });
  expect(inputs("admin.organization.update")).toHaveLength(5);
});

it.each([true, false])("reports status changes=%s and keeps detail after a deletion rejection", async (changed) => {
  const blocked = "组织中有待处理的任命";
  let deleteAttempts = 0;
  const { inputs, user } = await mountOrganization({
    "admin.organization.updateStatus": () => ({ ...done, changed }),
    "admin.organization.delete": () =>
      ++deleteAttempts === 1
        ? rpcFailure(409, DirectoryErrorCode.OrganizationHasOpenResponsibilityAssignment, blocked)
        : done,
  });
  await user.hover(screen.getByRole("button", { name: /状\s*态/ }));
  await user.click(await screen.findByText("切为「暂停」"));
  fireEvent.click(await screen.findByRole("button", { name: "确认变更" }));
  expect(await screen.findByText(changed ? "状态已更新" : "无需修改")).toBeVisible();
  await waitFor(() => expect(inputs("admin.organization.detail")).toHaveLength(2));
  expect(inputs("admin.organization.updateStatus")).toEqual([
    { orgCode: root.orgCode, status: OrganizationStatus.Pause },
  ]);
  if (!changed) return;
  await act(async () => message.destroy());
  const remove = () => fireEvent.click(screen.getByRole("button", { name: /删\s*除/ }));
  const title = `删除组织 ${root.orgName}？`;
  remove();
  expect(inputs("admin.organization.delete")).toEqual([]);
  await confirmModal(title);
  expect(await screen.findByText(blocked)).toBeVisible();
  expect(screen.getByRole("tab", { name: "责任任命" })).toBeVisible();
  expect(screen.queryByText(/已删除|操作已生效，但后续处理失败/)).not.toBeInTheDocument();
  expect(inputs("admin.organization.detail")).toHaveLength(2);
  expect(inputs("admin.organization.delete")).toEqual([{ orgCode: root.orgCode }]);
  remove();
  await confirmModal(title);
  expect(await screen.findByText("已删除")).toBeVisible();
  expect(await screen.findByText("请选择左侧组织查看详情")).toBeVisible();
  expect(inputs("admin.organization.delete")).toHaveLength(2);
});
