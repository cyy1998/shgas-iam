import OrganizationsPage from "@admin/pages/organizations";
import OrgTree from "@admin/pages/organizations/components/OrgTree";
import type { OrganizationChildrenPage } from "@admin/services/organization";
import { ClientDelegationStatus, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { message } from "antd";
import { expect, it, vi } from "vitest";
import { confirmModal, fillField, findModal, selectAntdOption, submitModal } from "~admin/test/mocks/factories";
import { adminCapabilitySummary, currentAdminUser, hrAdminCapabilitySummary } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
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
      previewDelete: { allowed: true, reason: null },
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
  expect(screen.getByText(/授权根 A（ROOT-A）切为「暂停」/)).toBeVisible();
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
  expect(screen.getByRole("button", { name: /删\s*除/ })).toBeEnabled();
  await user.hover(screen.getByRole("button", { name: /状\s*态/ }));
  expect(await screen.findByText("存在当前管理员不可管理的开放责任任命，请联系完整管理员处理")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByLabelText(/^状态/)).toBeDisabled();
  expect(dialog.getByRole("textbox", { name: "组织编码" })).toHaveAccessibleDescription("组织编码创建后不可修改。");
  expect(dialog.getByRole("combobox", { name: /^状态/ })).toHaveAccessibleDescription(/不可管理的开放责任任命/);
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
  const createDefinition = await drawer.findByRole("button", { name: "新建属性定义" });
  await waitFor(() => expect(createDefinition).toBeEnabled());
  fireEvent.click(createDefinition);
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
      return done;
    },
  });
  expect(await screen.findByText("ROOT-A（授权根 A）")).toBeVisible();
  let form = await editOrganization();
  const save = () => submitModal(form);
  for (const error of ["组织不存在", "组织冲突"]) {
    await save();
    expect(await screen.findByText(error)).toBeVisible();
    expect(form.getByRole("textbox", { name: "组织名称" })).toHaveValue(name);
    expect(inputs("admin.organization.detail")).toHaveLength(1);
  }
  await save();
  expect(await screen.findByText("无需修改")).toBeVisible();
  await waitFor(() => expect(inputs("admin.organization.detail")).toHaveLength(2));
  const input = { orgCode: root.orgCode, data: { orgName: root.orgName, orgType: root.orgType } };
  expect(inputs("admin.organization.update")).toEqual([input, input, input]);
  form = await editOrganization();
  await selectAntdOption(form.getByRole("combobox", { name: /^状态/ }), "暂停");
  await save();
  expect(await screen.findByText("更新成功")).toBeVisible();
  expect(inputs("admin.organization.update").at(-1)).toMatchObject({ data: { status: OrganizationStatus.Pause } });
  await waitFor(() => expect(inputs("admin.organization.detail")).toHaveLength(3));
  form = await editOrganization();
  fillField(form.getByRole("textbox", { name: "组织名称" }), "  已提交的组织名称  ");
  await save();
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
  let versions = 0;
  const { inputs, user } = await mountOrganization({
    "admin.organization.updateStatus": () => ({ ...done, changed }),
    "admin.organization.previewDelete": () => ({
      state: "ready",
      target: { kind: "organization", id: root.id, code: root.orgCode, name: root.orgName },
      version: String(++versions),
      employments: [],
      assignments: [],
      delegations: [],
    }),
    "admin.organization.confirmDelete": () =>
      ++deleteAttempts === 1 ? rpcFailure(409, DirectoryErrorCode.DeletionPreviewExpired, blocked) : done,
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
  expect(screen.queryByText("已删除")).not.toBeInTheDocument();
  expect(inputs("admin.organization.detail")).toHaveLength(2);
  expect(inputs("admin.organization.confirmDelete")).toEqual([
    { orgCode: root.orgCode, targetId: root.id, version: "1" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "重新预览" }));
  await confirmModal(title);
  expect(await screen.findByText("已删除")).toBeVisible();
  expect(await screen.findByText("请选择左侧组织查看详情")).toBeVisible();
  expect(inputs("admin.organization.confirmDelete").at(-1)).toEqual({
    orgCode: root.orgCode,
    targetId: root.id,
    version: "2",
  });
  expect(inputs("admin.organization.delete")).toEqual([]);
});

it("starts each edit, root create and child create form with its own initial values", async () => {
  const other = scopedOrganizationRoots[1];
  const { user, inputs } = await mountOrganization({
    "admin.organization.detail": ({ orgCode }) =>
      orgCode === other.orgCode ? { ...organization, ...other } : organization,
    "admin.organization.update": () => done,
  });
  const name = (dialog: Awaited<ReturnType<typeof findModal>>) => dialog.getByRole("textbox", { name: "组织名称" });
  const cancel = async (dialog: Awaited<ReturnType<typeof findModal>>) => {
    await user.click(dialog.getByRole("button", { name: /取\s*消/ }));
  };

  const edit = await editOrganization();
  fillField(name(edit), "未保存的组织 A");
  await cancel(edit);
  await user.click(screen.getByRole("button", { name: "新建根组织" }));
  const createRoot = await findModal("新建根组织");
  expect(name(createRoot)).toHaveValue("");
  fillField(name(createRoot), "未保存的根组织");
  await cancel(createRoot);
  await user.click(screen.getByRole("button", { name: /下级组织/ }));
  const createChild = await findModal("新建下级组织");
  expect(name(createChild)).toHaveValue("");
  expect(createChild.getByRole("textbox", { name: "上级组织" })).toHaveValue(root.orgCode);
  await cancel(createChild);

  await user.click(screen.getByText("(ROOT-B)"));
  await screen.findByRole("heading", { name: /授权根 B/ });
  const editOther = await editOrganization();
  expect(name(editOther)).toHaveValue(other.orgName);
  expect(editOther.getByRole("textbox", { name: "组织编码" })).toHaveValue(other.orgCode);
  fireEvent.click(editOther.getByRole("button", { name: /确\s*定/ }));
  await waitFor(() =>
    expect(inputs("admin.organization.update")).toEqual([
      { orgCode: other.orgCode, data: { orgName: other.orgName, orgType: other.orgType } },
    ]),
  );
});

it("keeps a late detail and children response out of the next selection and retries its failed detail", async () => {
  const other = scopedOrganizationRoots[1];
  const formerChild = { ...root, orgCode: "FORMER", orgName: "组织 A 的下级" };
  const pendingDetail = Promise.withResolvers<typeof organization>();
  const pendingChildren = Promise.withResolvers<ReturnType<typeof children>>();
  let nextReads = 0;
  const rpc = mockAdminRpc({
    "admin.organization.children": ({ parentOrgCode }) => {
      if (parentOrgCode === root.orgCode) return pendingChildren.promise;
      if (parentOrgCode === other.orgCode) return rpcFailure(503, undefined, "下级组织暂时不可用");
      return children(parentOrgCode);
    },
    "admin.organization.detail": ({ orgCode }) =>
      orgCode === root.orgCode
        ? pendingDetail.promise
        : ++nextReads === 1
          ? rpcFailure(503, undefined, "组织详情暂时不可用")
          : { ...organization, ...other },
    "admin.organization.selector": () => [],
  });
  server.use(rpc.handler);
  const { user } = render(<OrganizationsPage />);
  await user.click(await screen.findByText("(ROOT-A)"));
  await waitFor(() =>
    expect(rpc.requests.some(({ procedure }) => procedure === "admin.organization.detail")).toBe(true),
  );
  expect(screen.queryByText("请选择左侧组织查看详情")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /编\s*辑/ })).not.toBeInTheDocument();
  await user.click(screen.getByText("(ROOT-B)"));
  expect(await screen.findByText("组织详情暂时不可用")).toBeVisible();
  expect(screen.getByRole("button", { name: /重\s*试/ })).toBeVisible();
  await user.click(screen.getByText("(ROOT-B)"));
  await screen.findByRole("heading", { name: /授权根 B/ });
  await act(async () => {
    pendingDetail.resolve(organization);
    pendingChildren.resolve({ ...children(root.orgCode), result: [formerChild], total: 1 });
  });
  expect(await screen.findByText("无下级组织")).toBeVisible();
  expect(screen.queryByText(formerChild.orgName)).not.toBeInTheDocument();
  expect(screen.getByRole("heading", { name: /授权根 B/ })).toBeVisible();
});

it("retries a search, reveals a deep result and preserves the tree through definition and edit refreshes", async () => {
  const parent = { ...root, isLeaf: false };
  const section = { ...root, id: 11, orgCode: "SECTION", orgName: "中间组织", isLeaf: false };
  const group = { ...root, id: 12, orgCode: "GROUP", orgName: "搜索目标" };
  let rootReads = 0;
  let searchReads = 0;
  let name = group.orgName;
  const rpc = mockAdminRpc({
    "admin.organization.children": ({ parentOrgCode }) => {
      let result: typeof scopedOrganizationRoots;
      if (parentOrgCode === null) {
        if (++rootReads === 1) return rpcFailure(503, undefined, "组织树暂时不可用");
        result = [parent];
      } else if (parentOrgCode === parent.orgCode) result = [section];
      else if (parentOrgCode === section.orgCode) result = [{ ...group, orgName: name }];
      else result = [];
      return { result, total: result.length, pageNum: 1, pageSize: 50 };
    },
    "admin.organization.search": () =>
      ++searchReads === 1 ? rpcFailure(503, undefined, "组织搜索暂时不可用") : { result: [group], total: 1 },
    "admin.organization.selector": () => [{ ...group, fullPath: [parent, section, group] }],
    "admin.organization.detail": () => ({ ...organization, ...group, orgName: name }),
    "admin.organization.update": ({ data }) => {
      name = data.orgName ?? name;
      return done;
    },
  });
  server.use(rpc.handler);
  const { user } = render(<OrganizationsPage />);
  const retry = () => user.click(screen.getByRole("button", { name: /重\s*试/ }));
  expect(await screen.findAllByText("组织树暂时不可用")).not.toHaveLength(0);
  expect(screen.queryByText("暂无组织数据")).not.toBeInTheDocument();
  await retry();
  await screen.findByText("(ROOT-A)");

  const search = screen.getByRole("searchbox", { name: "搜索组织名称或编码" });
  fillField(search, "目标");
  expect(await screen.findByText("组织搜索暂时不可用")).toBeVisible();
  expect(screen.queryByText("无匹配结果")).not.toBeInTheDocument();
  await retry();
  await screen.findByText("搜索目标");
  fillField(search, "目标 ");
  await user.click(screen.getByText("搜索目标"));
  const tree = within(screen.getByRole("tree"));
  expect(await tree.findByText("(GROUP)")).toBeVisible();
  expect(tree.getByText("(GROUP)").closest("[role=treeitem]")).toHaveAttribute("aria-selected", "true");
  expect(tree.getByText("(SECTION)")).toBeVisible();
  expect(searchReads).toBe(2);

  await user.click(screen.getByRole("button", { name: "自定义属性" }));
  const definitions = await findModal("自定义属性定义");
  await user.click(definitions.getByRole("button", { name: "关闭" }));
  const edit = await editOrganization();
  expect(rootReads).toBe(2);
  expect(tree.getByText("(GROUP)")).toBeVisible();
  fillField(edit.getByRole("textbox", { name: "组织名称" }), "已改名的搜索目标");
  fireEvent.click(edit.getByRole("button", { name: /确\s*定/ }));
  expect(await screen.findByRole("heading", { name: /已改名的搜索目标/ })).toBeVisible();
  await waitFor(() => {
    const refreshedTree = within(screen.getByRole("tree"));
    expect(refreshedTree.getByText("已改名的搜索目标")).toBeVisible();
    expect(refreshedTree.getByText("(SECTION)")).toBeVisible();
  });
});

it("disables write actions while enabling an organization and submits once", async () => {
  const pending = Promise.withResolvers<typeof done>();
  const { user, inputs } = await mountOrganization({
    "admin.organization.detail": () => ({ ...organization, status: OrganizationStatus.Pause }),
    "admin.organization.updateStatus": () => pending.promise,
  });
  const status = () => screen.getByRole("button", { name: /状\s*态/ });
  await user.hover(status());
  await user.click(await screen.findByText("切为「正常」"));
  expect(status()).toBeDisabled();
  expect(screen.getByRole("button", { name: /编\s*辑/ })).toBeDisabled();
  await user.click(status());
  await act(async () => pending.resolve(done));
  expect(await screen.findByText("状态已更新")).toBeVisible();
  expect(inputs("admin.organization.updateStatus")).toEqual([
    { orgCode: root.orgCode, status: OrganizationStatus.Enable },
  ]);
});

it("discards lazy children that arrive after the tree is refreshed", async () => {
  const parent = { ...root, isLeaf: false };
  const former = { ...root, orgCode: "OLD", orgName: "刷新前的下级" };
  const current = { ...root, orgCode: "NEW", orgName: "刷新后的下级" };
  const pending = Promise.withResolvers<OrganizationChildrenPage>();
  const loadChildrenPage = vi.fn(async (parentOrgCode: string | null) => {
    if (parentOrgCode === null) return { ...children(null), result: [parent], total: 1 };
    return refreshed ? { ...children(parentOrgCode), result: [current], total: 1 } : pending.promise;
  });
  let refreshed = false;
  const onSelect = vi.fn();
  const { rerender } = render(<OrgTree loadChildrenPage={loadChildrenPage} onSelect={onSelect} />);
  const toggle = (await screen.findByText("(ROOT-A)")).closest("[role=treeitem]")?.querySelector(".ant-tree-switcher");
  if (!toggle) throw new Error("Missing organization tree expander");
  fireEvent.click(toggle);
  await waitFor(() => expect(loadChildrenPage).toHaveBeenCalledWith(parent.orgCode, 1));
  refreshed = true;
  rerender(<OrgTree loadChildrenPage={loadChildrenPage} onSelect={onSelect} reloadSeq={1} />);
  expect(await screen.findByText("(NEW)")).toBeVisible();
  await act(async () => pending.resolve({ ...children(parent.orgCode), result: [former], total: 1 }));
  expect(screen.queryByText("(OLD)")).not.toBeInTheDocument();
  expect(screen.getByText("(NEW)")).toBeVisible();
});

it("requests a load-more page once and keeps overlapping organization codes unique", async () => {
  const other = scopedOrganizationRoots[1];
  const pending = Promise.withResolvers<OrganizationChildrenPage>();
  const loadChildrenPage = vi.fn(async (_parentOrgCode: string | null, pageNum: number) =>
    pageNum === 1 ? { result: [root], total: 3, pageNum, pageSize: 1, pages: 3 } : pending.promise,
  );
  render(<OrgTree loadChildrenPage={loadChildrenPage} onSelect={vi.fn()} />);
  const more = await screen.findByText(/加载更多/);
  act(() => {
    fireEvent.click(more);
    fireEvent.click(more);
  });
  expect(screen.getByLabelText("正在加载更多组织")).toBeVisible();
  expect(loadChildrenPage.mock.calls).toEqual([
    [null, 1],
    [null, 2],
  ]);
  await act(async () => pending.resolve({ result: [root, other], total: 3, pageNum: 2, pageSize: 1, pages: 3 }));
  expect(await screen.findByText("(ROOT-B)")).toBeVisible();
  expect(screen.getAllByText("(ROOT-A)")).toHaveLength(1);
});

it.each(["children", "restricted"])("prevents confirmation when preview is blocked by %s", async (reason) => {
  const { inputs } = await mountOrganization({
    "admin.organization.detail": () => organizationDetail(false),
    "admin.organization.previewDelete": () => ({
      state: "blocked",
      reason,
      target: { kind: "organization", id: root.id, code: root.orgCode, name: root.orgName },
    }),
  });
  fireEvent.click(screen.getByRole("button", { name: /删\s*除/ }));
  const dialog = within(await screen.findByRole("dialog"));
  if (reason === "children") {
    const view = await dialog.findByRole("button", { name: "查看下级组织" });
    expect(dialog.queryByRole("button", { name: "结束关联并删除" })).not.toBeInTheDocument();
    fireEvent.click(view);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  } else {
    expect(await dialog.findByText(/无权管理/)).toBeVisible();
    expect(dialog.queryByText(/结束任职|结束责任任命|结束应用委托/)).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "结束关联并删除" })).not.toBeInTheDocument();
  }
  expect(inputs("admin.organization.confirmDelete")).toEqual([]);
});

it("previews blocked direct deletion, distinguishes outside holders and submits the reviewed version only", async () => {
  const { inputs } = await mountOrganization({
    "admin.organization.detail": () => organizationDetail(false),
    "admin.organization.previewDelete": () => ({
      state: "ready",
      target: { kind: "organization", id: root.id, code: root.orgCode, name: root.orgName },
      version: "reviewed",
      employments: [
        { id: 4, name: "待岗人员", username: "pending", isPrimary: true, status: 4, startTime: "2030-01-01" },
      ],
      assignments: [
        {
          id: 7,
          employmentId: 6,
          name: "外部人员",
          username: "external",
          typeName: "负责人",
          targetOrgName: root.orgName,
        },
      ],
      delegations: [
        {
          id: 9,
          clientName: "财务应用",
          status: ClientDelegationStatus.Enable,
          delegator: "delegator",
          delegatorName: "原经办人",
          delegateeName: "受托人",
          delegatee: "delegatee",
          startTime: "2025-01-01",
          endTime: "2025-02-01",
        },
      ],
    }),
    "admin.organization.confirmDelete": () => done,
  });
  fireEvent.click(screen.getByRole("button", { name: /删\s*除/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByText(/待生效.*主岗/)).toBeVisible();
  expect(dialog.getByText(/将结束 1 条任职（含 1 条主岗）、1 条责任任命、1 条应用委托/)).toBeVisible();
  expect(dialog.getByText(/外部人员.*仅结束任命，保留任职/)).toBeVisible();
  expect(dialog.getByText(/财务应用.*原经办人.*受托人.*已到期/)).toBeVisible();
  expect(dialog.getByText(/自然到期/)).toBeVisible();
  expect(dialog.getByText(/角色和权限/)).toBeVisible();
  expect(inputs("admin.organization.confirmDelete")).toEqual([]);
  fireEvent.click(dialog.getByRole("button", { name: "结束关联并删除" }));
  expect(
    await screen.findByText("已删除组织，已结束 1 条任职（含 1 条主岗）、1 条责任任命、1 条应用委托"),
  ).toBeVisible();
  expect(inputs("admin.organization.confirmDelete")).toEqual([
    { orgCode: root.orgCode, targetId: root.id, version: "reviewed" },
  ]);
});

it("refreshes the organization list instead of retrying a reused code with the old ID", async () => {
  const { inputs } = await mountOrganization({
    "admin.organization.previewDelete": () => rpcFailure(409, DirectoryErrorCode.DeletionPreviewExpired, "目标已变化"),
  });
  fireEvent.click(screen.getByRole("button", { name: /删\s*除/ }));
  const dialog = within(await screen.findByRole("dialog"));
  const refresh = await dialog.findByRole("button", { name: "刷新列表" });
  expect(dialog.getByText(/编码已被复用/)).toBeVisible();
  expect(dialog.queryByRole("button", { name: "重新预览" })).not.toBeInTheDocument();
  fireEvent.click(refresh);
  expect(await screen.findByText("请选择左侧组织查看详情")).toBeVisible();
  expect(inputs("admin.organization.previewDelete")).toEqual([{ orgCode: root.orgCode, targetId: root.id }]);
  expect(inputs("admin.organization.confirmDelete")).toEqual([]);
});
