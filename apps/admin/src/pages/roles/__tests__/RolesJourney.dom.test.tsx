import RolesPage from "@admin/pages/roles";
import type { RoleDetailVo, RoleSearchParams } from "@admin/services/role";
import { ClientStatus, RoleKind, RoleStatus, RoleType } from "@iam/contracts-core";
import { describe, expect, it } from "vitest";
import { confirmModal, selectAntdOption, submitModal } from "~admin/test/mocks/factories";
import { mockAdminRpc, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { editRole, mutation, page, profile, reads, registerRoleMutationFixture, role } from "./role-journey";

registerMswLifecycle();
registerAdminAppLifecycle();
const client = { id: 1, clientCode: "portal", clientName: "门户应用", status: ClientStatus.Enable };
const base = {
  description: null,
  assignmentCount: 0,
  isDelete: false,
  members: [],
  containers: [],
  createTime: "2026-01-01T00:00:00Z",
  updateTime: "2026-01-01T00:00:00Z",
};
const composite: RoleDetailVo = {
  ...base,
  id: 1,
  roleCode: "global:work",
  roleName: "工单职责",
  roleType: RoleType.Global,
  roleKind: RoleKind.Composite,
  client: null,
  clientId: null,
  status: RoleStatus.Enable,
  statusText: "正常",
};

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

it("filters the drawer's assignments by target type, keyword and scope and resets them together", async () => {
  const rpc = mockAdminRpc({
    "admin.role.search": () => ({ result: [composite], total: 1 }),
    "admin.role.detail": () => composite,
    "admin.role.assignments.search": () => ({ result: [], total: 0 }),
  });
  server.use(rpc.handler);
  const { user } = render(<RolesPage />);
  fireEvent.click(await screen.findByRole("button", { name: "编辑" }));
  const panel = within(await screen.findByRole("region", { name: "分配对象" }));
  await user.click(panel.getByRole("combobox", { name: "类型" }));
  await user.click(await screen.findByTitle("组织", { exact: true }));
  const text = panel.getByRole("textbox", { name: "对象" });
  fill(text, "总部");
  await user.click(panel.getByRole("combobox", { name: "作用范围" }));
  await user.click(await screen.findByTitle("含下级组织", { exact: true }));
  await user.click(panel.getByRole("button", { name: /查\s*询/ }));
  const lastSearch = () =>
    rpc.requests.filter(({ procedure }) => procedure === "admin.role.assignments.search").at(-1)?.input;
  await waitFor(() =>
    expect(lastSearch()).toEqual({
      roleCode: composite.roleCode,
      query: {
        pageNum: 1,
        pageSize: 10,
        conditions: {
          fuzzyConditions: { text: "总部" },
          exactConditions: { targetType: "organization", includeDescendants: true },
        },
      },
    }),
  );
  await user.click(panel.getByRole("button", { name: /重\s*置/ }));
  await waitFor(() =>
    expect(lastSearch()).toEqual({
      roleCode: composite.roleCode,
      query: { pageNum: 1, pageSize: 10, conditions: { fuzzyConditions: {}, exactConditions: {} } },
    }),
  );
  expect(panel.getByRole("textbox", { name: "对象" })).toHaveValue("");
});

it("corrects a rejected Global Composite Role creation without losing form choices", async () => {
  let role: RoleDetailVo | undefined;
  let tries = 0;
  const rpc = mockAdminRpc({
    "admin.client.search": () => ({ result: [client], total: 1 }),
    "admin.role.search": () => ({ result: role ? [role] : [], total: role ? 1 : 0 }),
    "admin.role.detail": () => role,
    "admin.role.assignments.search": () => ({ result: [], total: 0 }),
    "admin.role.create": (input) => {
      if (++tries === 1) return rpcFailure(409, undefined, "角色编码已存在");
      role = { ...composite, roleCode: input.roleCode, roleName: input.roleName };
      return { changed: true, result: role };
    },
  });
  server.use(rpc.handler);
  const { user } = render(<RolesPage />);
  fireEvent.click(await screen.findByRole("button", { name: /新建角色/ }));
  const form = within(await screen.findByRole("dialog"));
  await user.click(await form.findByRole("combobox", { name: "角色形态" }));
  await user.click(await screen.findByTitle("组合角色", { exact: true }));
  await selectAntdOption(form.getByRole("combobox", { name: "所属应用" }), "门户应用（portal）");
  await user.click(form.getByRole("combobox", { name: "角色归属" }));
  await user.click(await screen.findByTitle("全局角色", { exact: true }));
  const code = form.getByRole("textbox", { name: "角色编码" });
  expect(form.queryByRole("combobox", { name: "所属应用" })).not.toBeInTheDocument();
  await user.click(code);
  await user.paste("global:reviewer");
  fill(form.getByRole("textbox", { name: "角色名称" }), "审核职责");
  await submitModal(form);
  expect(await screen.findByText("角色编码已存在")).toBeVisible();
  expect(form.queryByRole("combobox", { name: "所属应用" })).not.toBeInTheDocument();
  expect(form.getByRole("textbox", { name: "角色名称" })).toHaveValue("审核职责");
  fill(code, "review-duty");
  await submitModal(form);
  await screen.findByRole("row", { name: /global:review-duty.*详情/ });
  const detail = within(await screen.findByRole("region", { name: "基本信息" }));
  expect(detail.getByText("组合角色", { exact: true })).toBeVisible();
  expect(detail.getByText("全局角色", { exact: true })).toBeVisible();
  const writes = rpc.collectMutationRequests().map(({ input }) => input);
  const globalInput = { roleKind: "composite", roleType: "global", roleName: "审核职责", status: 1, description: null };
  expect(writes).toEqual([
    { ...globalInput, roleCode: "global:reviewer" },
    { ...globalInput, roleCode: "global:review-duty" },
  ]);
});

it("adds a member from page two, retains the rejected cycle draft, then shows the reverse relation and removes it", {
  timeout: 15_000,
}, async () => {
  const container = { ...composite };
  const member: RoleDetailVo = {
    ...base,
    id: 32,
    roleCode: "portal:reviewer",
    roleName: "工单审核",
    roleType: RoleType.Client,
    roleKind: RoleKind.Basic,
    client,
    clientId: client.id,
    status: RoleStatus.Pause,
    statusText: "暂停",
  };
  const earlier = Array.from({ length: 30 }, (_, index) => ({
    ...member,
    id: index + 2,
    roleCode: `portal:review-step-${index + 1}`,
    roleName: `工单审核 ${index + 1}`,
  }));
  const queries: RoleSearchParams[] = [];
  let patches = 0;
  const rpc = mockAdminRpc({
    "admin.client.search": () => ({ result: [client], total: 1 }),
    "admin.role.search": (query) => {
      queries.push(query);
      const { exactConditions, fuzzyConditions } = query.conditions;
      const text = fuzzyConditions.text ?? "";
      const roles = exactConditions.clientCode || text ? [container, ...earlier, member] : [container, member];
      const matches = roles.filter(
        (role) =>
          (!exactConditions.clientCode || role.client?.clientCode === exactConditions.clientCode) &&
          (role.roleCode.includes(text) || role.roleName.includes(text)),
      );
      const { pageNum = 1, pageSize = 10 } = query;
      return {
        result: matches.slice((pageNum - 1) * pageSize, pageNum * pageSize),
        total: matches.length,
        pageNum,
        pageSize,
        pages: Math.ceil(matches.length / pageSize),
      };
    },
    "admin.role.detail": ({ roleCode }) => (roleCode === container.roleCode ? container : member),
    "admin.role.assignments.search": () => ({ result: [], total: 0 }),
    "admin.role.update": ({ data }) => {
      if (++patches === 1) return rpcFailure(400, undefined, "角色包含关系不能形成循环");
      const add = data.inclusions?.addRoleIds.includes(member.id);
      container.members = add ? [{ ...member }] : [];
      member.containers = add ? [{ ...container }] : [];
      return { changed: true, result: null };
    },
  });
  server.use(rpc.handler);
  const app = render(<RolesPage />);
  const { user } = app;
  const editContainer = async () =>
    fireEvent.click(
      within(await screen.findByRole("row", { name: /global:work.*详情/ })).getByRole("button", { name: "编辑" }),
    );
  await editContainer();
  const drawer = within(await screen.findByRole("dialog"));
  const direct = within(await drawer.findByRole("region", { name: "直接成员" }));
  await user.click(direct.getByRole("combobox", { name: "筛选成员应用" }));
  await user.click(
    (await screen.findAllByText("门户应用（portal）", { exact: true })).at(-1) ??
      screen.getByRole("option", { name: /门户应用/ }),
  );
  fill(direct.getByRole("combobox", { name: "添加直接成员" }), "工单审核");
  const next = await direct.findByRole("button", { name: "成员结果下一页" });
  await waitFor(() => expect(next).toBeEnabled());
  await user.click(next);
  const options = await screen.findAllByText(/portal:reviewer.*门户应用.*暂停/);
  await user.click(options[options.length - 1]);
  expect(queries).toContainEqual(
    expect.objectContaining({
      pageNum: 2,
      conditions: { exactConditions: { clientCode: "portal" }, fuzzyConditions: { text: "工单审核" } },
    }),
  );
  expect(direct.getByText(/启用后/)).toBeInTheDocument();
  const save = () => submitModal(drawer, /^保\s*存$/);
  await save();
  expect(await screen.findByText("角色包含关系不能形成循环")).toBeVisible();
  expect(direct.getByRole("button", { name: /移除.*工单审核/ })).toBeVisible();
  await save();
  await waitFor(() => expect(direct.queryByRole("combobox", { name: "添加直接成员" })).not.toBeInTheDocument());
  const persisted = within(await drawer.findByRole("region", { name: "直接成员" }));
  expect(await persisted.findByText("工单审核", { exact: true })).toBeVisible();

  fireEvent.click(await screen.findByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  const memberRow = within(await screen.findByRole("row", { name: /portal:reviewer.*详情/ }));
  await app.user.click(memberRow.getByRole("button", { name: "详情" }));
  expect(within(await screen.findByRole("region", { name: "直接包含方" })).getByText(container.roleName)).toBeVisible();

  fireEvent.click(await screen.findByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  await editContainer();
  const reopened = within(await screen.findByRole("region", { name: "直接成员" }));
  await app.user.click(reopened.getByRole("button", { name: /移除.*工单审核/ }));
  await app.user.click(screen.getByRole("button", { name: /保\s*存/ }));
  await waitFor(() => expect(rpc.collectMutationRequests()).toHaveLength(3));
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toMatchObject([
    { data: { inclusions: { addRoleIds: [member.id], removeRoleIds: [] } } },
    { data: { inclusions: { addRoleIds: [member.id], removeRoleIds: [] } } },
    { data: { inclusions: { addRoleIds: [], removeRoleIds: [member.id] } } },
  ]);
});

describe("Role mutations", () => {
  registerRoleMutationFixture();
  it.each(["delete", "reset", "search"])("returns to page one after %s from page two", async (action) => {
    const lastRole = { ...role, id: 2, roleCode: "last", roleName: "末页角色" };
    let deleted = false;
    const rpc = mockAdminRpc({
      "admin.role.search": ({ pageNum }) => ({
        result: pageNum === 2 ? (deleted ? [] : [lastRole]) : [role],
        total: deleted ? 20 : 21,
      }),
      "admin.role.delete": () => {
        deleted = true;
        return { changed: true, result: null };
      },
    });
    server.use(rpc.handler);
    const { user } = await page();
    if (action === "reset") {
      const search = screen.getByPlaceholderText("搜索角色编码或名称");
      fill(search, "角色");
      await user.type(search, "{Enter}");
      await waitFor(() =>
        expect(rpc.requests.at(-1)?.input).toMatchObject({ conditions: { fuzzyConditions: { text: "角色" } } }),
      );
    }
    await user.click(screen.getByRole("button", { name: "下一页" }));
    await screen.findByText(lastRole.roleName);
    if (action === "delete") {
      await user.click(screen.getByRole("button", { name: "删除" }));
      await confirmModal(`删除角色 ${lastRole.roleName}？`);
    } else if (action === "reset") {
      await user.click(screen.getByRole("button", { name: /重\s*置/ }));
    } else {
      const search = screen.getByPlaceholderText("搜索角色编码或名称");
      fill(search, "角色");
      await user.type(search, "{Enter}");
    }
    expect(await screen.findByText(role.roleName)).toBeVisible();
    expect(rpc.requests.at(-1)?.input).toMatchObject({
      pageNum: 1,
      conditions: { fuzzyConditions: action === "search" ? { text: "角色" } : {} },
    });
  });

  it("retries a failed initial role detail read inside the drawer", async () => {
    reads.detail.mockReturnValueOnce(rpcFailure(503, undefined, "详情不可用"));
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "详情" }));
    const drawer = within(await screen.findByRole("dialog"));
    expect(await drawer.findByText("详情不可用")).toBeVisible();
    await user.click(drawer.getByRole("button", { name: /重\s*试/ }));
    expect(await drawer.findByRole("region", { name: "基本信息" })).toBeVisible();
  });

  it("retries a failed member search without discarding the search term", async () => {
    let attempts = 0;
    const rpc = mockAdminRpc({
      "admin.role.search": ({ conditions }) => {
        if (conditions.fuzzyConditions.text !== "阅读") return { result: [composite], total: 1, pages: 1 };
        return ++attempts === 1 ? rpcFailure(503) : { result: [{ ...role, id: 2 }], total: 1, pages: 1 };
      },
      "admin.role.detail": () => composite,
      "admin.role.assignments.search": () => ({ result: [], total: 0 }),
    });
    server.use(rpc.handler);
    const { user } = render(<RolesPage />);
    await user.click(await screen.findByRole("button", { name: "编辑" }));
    const picker = await screen.findByRole("combobox", { name: "添加直接成员" });
    await user.click(picker);
    fill(picker, "阅读");
    expect(await screen.findByText("成员角色加载失败")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "重试" }));
    await waitFor(() => expect(attempts).toBe(2));
    await user.click(await screen.findByText(/阅读角色（reader）/));
    expect(within(screen.getByRole("region", { name: "直接成员" })).getByText(role.roleName)).toBeVisible();
  });

  it("lists Global Roles with no Client and filters by Role type", async () => {
    const globalRole: RoleDetailVo = {
      ...role,
      id: 2,
      roleCode: "global:reviewer",
      roleName: "全局审核员",
      roleType: RoleType.Global,
      clientId: null,
      client: null,
    };
    reads.search.mockImplementation((query: RoleSearchParams) =>
      query.conditions.exactConditions.roleType === RoleType.Global ? [globalRole] : [role, globalRole],
    );
    reads.detail.mockImplementation(({ roleCode }: { roleCode: string }) =>
      roleCode === globalRole.roleCode ? globalRole : role,
    );
    const { user } = await page();
    const globalRow = await screen.findByRole("row", { name: /全局审核员/ });
    expect(within(globalRow).getByRole("cell", { name: "全局角色" })).toBeVisible();
    expect(within(globalRow).getByRole("cell", { name: "无" })).toBeVisible();

    await user.click(screen.getByRole("combobox", { name: "角色归属" }));
    await user.click(await screen.findByText("全局角色", { selector: ".ant-select-item-option-content" }));
    await waitFor(() => expect(screen.queryByText(role.roleName)).not.toBeInTheDocument());
    expect(reads.search).toHaveBeenLastCalledWith(
      expect.objectContaining({
        conditions: { fuzzyConditions: {}, exactConditions: { roleType: RoleType.Global } },
      }),
    );

    await user.click(within(screen.getByRole("row", { name: /全局审核员/ })).getByRole("button", { name: "详情" }));
    const currentProfile = within(await screen.findByRole("region", { name: "基本信息" }));
    expect(currentProfile.getByText("全局角色")).toBeVisible();
    expect(currentProfile.getByText("无")).toBeVisible();
  });

  it("completes an edit without stale status and refreshes the list", async () => {
    const requests = mutation("update");
    const { user } = await editRole();
    const name = profile().getByRole("textbox", { name: "角色名称" });
    fill(name, "更新角色");
    const searchesBeforeSubmit = reads.search.mock.calls.length;
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("角色已更新")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { roleCode: "reader", data: { roleName: "更新角色" } } }]);
    await waitFor(() => expect(profile().queryByRole("textbox", { name: "角色名称" })).not.toBeInTheDocument());
    expect(screen.getByRole("dialog")).toBeVisible();
    expect(screen.getByRole("region", { name: "分配对象" })).toBeVisible();
    await waitFor(() => expect(reads.search.mock.calls.length).toBeGreaterThan(searchesBeforeSubmit));
  });

  it("distinguishes a no-op status update from a change", async () => {
    const { user } = await page();
    for (const changed of [false, true]) {
      const requests = mutation("updateStatus", changed);
      const statusButton = screen.getByRole("button", { name: "状态" });
      await user.hover(statusButton);
      fireEvent.click(await screen.findByRole("menuitem", { name: "切为「暂停」" }));
      await user.unhover(statusButton);
      expect(await screen.findByText(changed ? "状态已更新" : "无需修改")).toBeVisible();
      await waitFor(() => expect(screen.queryByRole("menuitem", { name: "切为「暂停」" })).not.toBeInTheDocument());
      expect(requests).toHaveLength(1);
    }
  });

  it("disables only the role with a pending status update", async () => {
    const gate = Promise.withResolvers<{ changed: true; result: null }>();
    const otherRole = { ...role, id: 2, roleCode: "other", roleName: "其他角色" };
    const rpc = mockAdminRpc({
      "admin.role.search": () => ({ result: [role, otherRole], total: 2 }),
      "admin.role.updateStatus": () => gate.promise,
    });
    server.use(rpc.handler);
    const { user } = await page();
    const target = within(screen.getByRole("row", { name: /阅读角色/ })).getByRole("button", { name: "状态" });
    const other = within(screen.getByRole("row", { name: /其他角色/ })).getByRole("button", { name: "状态" });
    try {
      await user.hover(target);
      await user.click(await screen.findByRole("menuitem", { name: "切为「暂停」" }));
      await waitFor(() => expect(target).toBeDisabled());
      expect(target).toHaveAccessibleDescription("正在更新角色状态");
      expect(other).toBeEnabled();
      await user.click(target);
    } finally {
      gate.resolve({ changed: true, result: null });
    }
    expect(await screen.findByText("状态已更新")).toBeVisible();
    expect(rpc.collectMutationRequests()).toHaveLength(1);
  });

  it("keeps a rejected role visible and confirms deletion again on retry", async () => {
    const { user } = await page();
    for (const rejected of [true, false]) {
      const before = reads.search.mock.calls.length;
      const requests = mutation("delete", true, rejected ? 409 : undefined);
      await user.click(screen.getByRole("button", { name: "删除" }));
      expect(requests).toEqual([]);
      await confirmModal("删除角色 阅读角色？");
      expect(await screen.findByText(rejected ? "角色写入失败" : "角色已删除")).toBeVisible();
      expect(requests).toEqual([{ "0": { roleCode: role.roleCode } }]);
      if (rejected) {
        expect(screen.getByText(role.roleName)).toBeVisible();
        expect(screen.queryByText("角色已删除")).not.toBeInTheDocument();
        expect(reads.search).toHaveBeenCalledTimes(before);
      }
    }
  });
});
