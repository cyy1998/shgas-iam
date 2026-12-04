import OrganizationsPage from "@admin/pages/organizations";
import { ApiErrorCode, OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { confirmModal, fillField } from "~admin/test/mocks/factories";
import { adminCapabilitySummary, currentAdminUser } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, mockCurrentAdminUser, rpcFailure } from "~admin/test/mocks/rpc";
import { mockScopedManagement, scopedOrganizationRoots } from "~admin/test/mocks/scoped-management";
import { server } from "~admin/test/mocks/server";
import { render, screen, setTestAccess, waitFor, within } from "~admin/test/render";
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
      rpcFailure(409, ApiErrorCode.OrganizationHasOpenResponsibilityAssignment, blocker),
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
    "admin.organization.children": ({ parentOrgCode }) => children(parentOrgCode),
    "admin.organization.detail": () => organizationDetail(false),
  });
  const { user } = renderAdminApp(path);
  const firstRoot = await screen.findByText("授权根 A", { exact: true });
  expect(screen.getByText("授权根 B", { exact: true })).toBeVisible();
  expect(screen.queryByText("范围外根")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /新建根组织/ })).not.toBeInTheDocument();
  await user.click(firstRoot);
  expect(await screen.findByRole("button", { name: /下级组织/ })).toBeEnabled();
  expect(screen.getByRole("button", { name: /状\s*态/ })).toBeDisabled();
  expect(screen.getByRole("button", { name: /删\s*除/ })).toBeDisabled();
  await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(await dialog.findByLabelText(/^状态/)).toBeDisabled();
  await user.click(dialog.getByRole("button", { name: /取\s*消/ }));
  expect(rpc.collectMutationRequests()).toEqual([]);
});

describe("Organization mutations", () => {
  const allowed = { allowed: true, reason: null } as const;
  const organization = {
    id: 10,
    orgCode: "ROOT-A",
    orgName: "Root A",
    parentId: -1,
    businessParentId: -1,
    path: "/10",
    level: OrganizationLevel.One,
    orgType: OrganizationType.Company,
    orderNum: 0,
    isVirtual: false,
    isEntity: true,
    status: OrganizationStatus.Enable,
    isDelete: false,
    createTime: "2026-01-01T00:00:00Z",
    updateTime: "2026-01-01T00:00:00Z",
    isLeaf: true,
    parentCode: null,
    parentName: null,
    statusText: "正常",
    childrenCount: 0,
    employmentCount: 0,
    allowedActions: {
      createChild: allowed,
      edit: allowed,
      changeStatus: allowed,
      delete: allowed,
    },
  };
  const reads = { detail: vi.fn(), children: vi.fn() };
  let fullPath: { orgCode: string; orgName: string }[];
  const costCenter = {
    entityType: "organization",
    code: "cost_center",
    displayName: "成本中心",
    description: null,
    orderNum: 0,
    enabled: true,
    valueType: "text",
    options: [],
  } as const;
  let definitions: Array<typeof costCenter>;
  let detailAttributes: Record<string, string>;

  let currentName: string;
  beforeEach(() => {
    setTestAccess({ canCreateOrganizationRoot: true });
    currentName = organization.orgName;
    fullPath = [organization];
    definitions = [];
    detailAttributes = {};
    reads.detail.mockReset();
    reads.children.mockReset();

    server.use(
      mockCurrentAdminUser(),
      mockAdminRpc({
        "admin.organization.detail": () => {
          reads.detail();
          return {
            ...organization,
            orgName: currentName,
            customAttributeDefinitions: definitions,
            customAttributes: detailAttributes,
          };
        },
        "admin.customAttribute.list": () => definitions,
        "admin.organization.selector": () => [{ ...organization, fullPath }],
        "admin.organization.children": ({ parentOrgCode }) => {
          reads.children();
          const result = parentOrgCode === null ? [organization] : [];
          return { result, total: result.length, pageNum: 1, pageSize: 50 };
        },
        "admin.organizationResponsibility.listAssignments": () => ({ items: [], total: 0, nextCursor: null }),
      }).handler,
    );
  });
  function mutation(procedure: string, changed = true, status?: number, committed = false) {
    const requests: unknown[] = [];
    server.use(
      http.post(`*/rpc/admin.organization.${procedure}`, async ({ request }) => {
        requests.push(await request.json());
        if (committed) currentName = "已提交的组织名称";
        return status
          ? HttpResponse.json(
              [
                {
                  error: {
                    message: status === 409 ? "组织冲突" : "组织不存在",
                    code: -32603,
                    data: {
                      httpStatus: status,
                      ...(committed ? { serviceCode: ApiErrorCode.AdminMutationCommitted } : {}),
                    },
                  },
                },
              ],
              { status },
            )
          : HttpResponse.json([
              {
                result: {
                  data: {
                    changed,
                    result: procedure === "create" ? organization : null,
                  },
                },
              },
            ]);
      }),
    );
    return requests;
  }

  async function page() {
    const view = render(<OrganizationsPage />);
    await view.user.click(await screen.findByText("(ROOT-A)"));
    await screen.findByRole("button", { name: /编\s*辑/ });
    return view;
  }
  it("creates an organization attribute definition and applies it to the creation form", async () => {
    const creationRequests = mutation("create");
    const definitionRequests: unknown[] = [];
    server.use(
      http.post("*/rpc/admin.customAttribute.create", async ({ request }) => {
        definitionRequests.push(await request.json());
        definitions = [costCenter];
        return HttpResponse.json([{ result: { data: { changed: true, result: costCenter } } }]);
      }),
    );
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "自定义属性" }));
    const drawer = within(await screen.findByRole("dialog", { name: "自定义属性定义" }));
    await user.click(await drawer.findByRole("button", { name: "新建属性定义" }));
    fillField(drawer.getByRole("textbox", { name: /属性编码/ }), "cost_center");
    fillField(drawer.getByRole("textbox", { name: /显示名称/ }), "成本中心");
    await user.click(drawer.getByRole("button", { name: "保存定义" }));
    expect(await drawer.findByText("成本中心")).toBeInTheDocument();
    expect(definitionRequests).toMatchObject([{ "0": { entityType: "organization", code: "cost_center" } }]);
    await user.click(drawer.getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "新建根组织" }));
    const form = within(await screen.findByRole("dialog"));
    fillField(form.getByRole("textbox", { name: "组织编码" }), "NEW");
    fillField(form.getByRole("textbox", { name: "组织名称" }), "新组织");
    fillField(await form.findByRole("textbox", { name: "成本中心" }), "FIN-2");
    await user.click(form.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("创建成功")).toBeInTheDocument();
    expect(creationRequests).toMatchObject([{ "0": { customAttributes: { cost_center: "FIN-2" } } }]);
  });

  it("shows the current organization value in details and submits a clear from edit", async () => {
    const requests = mutation("update");
    definitions = [costCenter];
    detailAttributes = { cost_center: "FIN-1" };
    const { user } = await page();
    expect(await screen.findByText("FIN-1")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const form = within(await screen.findByRole("dialog", { name: "编辑组织" }));
    const costCenterField = await form.findByRole("textbox", { name: "成本中心" });
    expect(costCenterField).toHaveValue("FIN-1");
    await user.clear(costCenterField);
    await user.click(form.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("更新成功")).toBeInTheDocument();
    expect(requests).toMatchObject([{ "0": { data: { customAttributes: { cost_center: null } } } }]);
  });
  it.each([
    [[organization], "ROOT-A（Root A）"],
    [
      [{ orgCode: "GROUP", orgName: "集团" }, { orgCode: "COMPANY", orgName: "公司" }, organization],
      "GROUP（集团） / COMPANY（公司） / ROOT-A（Root A）",
    ],
  ])("shows organization codes and names for the full path", async (nodes, label) => {
    fullPath = nodes;
    await page();
    expect(await screen.findByText(label)).toBeInTheDocument();
    expect(screen.queryByText("/10")).not.toBeInTheDocument();
  });

  it("creates only an enabled organization and refreshes the tree", async () => {
    const requests = mutation("create");
    const { user } = await page();
    const initialReads = reads.children.mock.calls.length;
    await user.click(screen.getByRole("button", { name: "新建根组织" }));
    const dialog = within(await screen.findByRole("dialog"));
    fillField(dialog.getAllByRole("textbox")[0], "  NEW  ");
    fillField(dialog.getAllByRole("textbox")[1], "  新组织  ");
    await user.click(dialog.getAllByRole("combobox")[1]);
    expect(
      screen.queryByText("暂停", {
        selector: ".ant-select-item-option-content",
      }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByText("停用", {
        selector: ".ant-select-item-option-content",
      }),
    ).not.toBeInTheDocument();
    await user.click(dialog.getByRole("textbox", { name: "组织名称" }));
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("创建成功")).toBeInTheDocument();
    expect(requests).toMatchObject([
      {
        "0": {
          orgCode: "NEW",
          orgName: "新组织",
          status: OrganizationStatus.Enable,
        },
      },
    ]);
    await waitFor(() => expect(reads.children.mock.calls.length).toBeGreaterThan(initialReads));
  });
  it.each([true, false])("reports edit changed=%s and omits untouched status", async (changed) => {
    const requests = mutation("update", changed);
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText(changed ? "更新成功" : "无需修改")).toBeInTheDocument();
    expect(requests).toEqual([
      {
        "0": {
          orgCode: "ROOT-A",
          data: { orgName: "Root A", orgType: OrganizationType.Company },
        },
      },
    ]);
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
  });
  it("normalizes an edited organization name before submitting", async () => {
    const requests = mutation("update");
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const dialog = within(await screen.findByRole("dialog"));
    const nameInput = dialog.getByRole("textbox", { name: "组织名称" });
    fillField(nameInput, "  Renamed organization  ");
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("更新成功")).toBeInTheDocument();
    expect(requests).toMatchObject([
      {
        "0": {
          orgCode: "ROOT-A",
          data: { orgName: "Renamed organization" },
        },
      },
    ]);
  });
  it("includes an explicitly changed edit status", async () => {
    const requests = mutation("update");
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("combobox", { name: "状态" }));
    await user.click(
      await screen.findByText("暂停", {
        selector: ".ant-select-item-option-content",
      }),
    );
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("更新成功")).toBeInTheDocument();
    expect(requests).toMatchObject([{ "0": { data: { status: OrganizationStatus.Pause } } }]);
  });
  it.each([404, 409])("keeps a rejected edit open for HTTP %s", async (status) => {
    const requests = mutation("update", false, status);
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText(status === 409 ? "组织冲突" : "组织不存在")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });
  it("refreshes committed facts without replay and retains the repair warning", async () => {
    const requests = mutation("update", false, 500, true);
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /编\s*辑/ }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
    expect(await screen.findByText("操作已生效，但后续处理失败，请刷新确认并联系管理员修复")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect((await screen.findAllByText("已提交的组织名称", { exact: true }))[0]).toBeVisible();
  });
  it.each([true, false])("reports status changed=%s and refreshes the selected detail", async (changed) => {
    const requests = mutation("updateStatus", changed);
    const { user } = await page();
    await user.hover(screen.getByRole("button", { name: /状\s*态/ }));
    await user.click(await screen.findByText("切为「暂停」"));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "确认变更" }));
    expect(await screen.findByText(changed ? "状态已更新" : "无需修改")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
  });
  it("clears the selected detail after deletion", async () => {
    const requests = mutation("delete");
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: /删\s*除/ }));
    const dialog = within(await screen.findByRole("dialog"));
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("已删除")).toBeInTheDocument();
    expect(await screen.findByText("请选择左侧组织查看详情")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });
});

it("retains the selected organization after a rejected delete without replaying the operation", async () => {
  const blocked = "组织中有待处理的任命";
  const rpc = mockScopedManagement({
    "admin.authorization.capabilitySummary": () => adminCapabilitySummary,
    "admin.organization.children": ({ parentOrgCode }) => children(parentOrgCode),
    "admin.organization.detail": () => {
      const detail = organizationDetail(true);
      return { ...detail, allowedActions: { ...detail.allowedActions, delete: { allowed: true, reason: null } } };
    },
    "admin.organization.delete": () =>
      rpcFailure(409, ApiErrorCode.OrganizationHasOpenResponsibilityAssignment, blocked),
  });
  server.use(mockCurrentAdminUser());
  const { user } = renderAdminApp(path);
  await user.click(await screen.findByText("授权根 A", { exact: true }));
  await user.click(await screen.findByRole("button", { name: /删\s*除/ }));
  expect(rpc.collectMutationRequests()).toEqual([]);
  await confirmModal("删除组织 授权根 A？");
  expect(await screen.findByText(blocked)).toBeVisible();
  expect(screen.getByRole("tab", { name: "责任任命" })).toBeVisible();
  expect(rpc.collectMutationRequests().map(({ procedure, input }) => ({ procedure, input }))).toEqual([
    { procedure: "admin.organization.delete", input: { orgCode: root.orgCode } },
  ]);
});
