import UsersPage from "@admin/pages/users";
import type { UserSearchParams } from "@admin/services/user";
import * as auth from "@admin/utils/auth";
import { UserStatus } from "@iam/contracts";
import { HttpResponse, http } from "msw";
import { describe, expect, it, vi } from "vitest";
import { confirmModal, fillField, findModal } from "~admin/test/mocks/factories";
import { adminUserDetail, adminUserSearchResult, hrAdminUserDetail } from "~admin/test/mocks/fixtures";
import { mockAdminRpc, rpcFailure } from "~admin/test/mocks/rpc";
import { mockScopedManagement } from "~admin/test/mocks/scoped-management";
import { server } from "~admin/test/mocks/server";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { locationAttribute, mutation, openEdit, registerUserMutations, renderPage } from "./user-journey";

registerMswLifecycle();
registerAdminAppLifecycle();

const entry = "/iam-admin/users";

it("paginates, trims the server search keyword and resets exact filters and pagination", async () => {
  const inputs: UserSearchParams[] = [];
  server.use(
    mockAdminRpc({
      "admin.user.search": (input) => {
        inputs.push(input);
        return { ...adminUserSearchResult, total: 45 };
      },
    }).handler,
  );
  const { user } = render(<UsersPage />);
  await screen.findByRole("row", { name: /张三/ }, { timeout: 3000 });
  await user.click(screen.getByRole("button", { name: "下一页" }));
  await waitFor(() => expect(inputs.at(-1)?.pageNum).toBe(2));

  const search = screen.getByRole("searchbox", { name: "搜索用户" });
  fireEvent.change(search, { target: { value: "  张三  " } });
  await user.type(search, "{Enter}");
  await waitFor(() =>
    expect(inputs.at(-1)).toMatchObject({
      pageNum: 1,
      conditions: { fuzzyConditions: { text: "张三" } },
    }),
  );
  await user.click(screen.getByRole("combobox", { name: "用户状态" }));
  await user.click(await screen.findByTitle("暂停", { exact: true }));
  await waitFor(() => expect(inputs.at(-1)?.conditions?.exactConditions?.statuses).toEqual([UserStatus.Pause]));
  await user.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() =>
    expect(inputs.at(-1)).toMatchObject({
      pageNum: 1,
      conditions: { fuzzyConditions: {}, exactConditions: {} },
    }),
  );
  expect(search).toHaveValue("");
});

it("shows an unavailable list as an error and reloads it on explicit retry", async () => {
  let reads = 0;
  server.use(
    mockAdminRpc({
      "admin.user.search": () => (++reads === 1 ? rpcFailure(503) : adminUserSearchResult),
    }).handler,
  );
  const { user } = render(<UsersPage />);
  expect(await screen.findByRole("alert")).toHaveTextContent("用户列表加载失败");
  expect(screen.queryByText("暂无用户")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /重\s*试/ }));
  await waitFor(() => expect(screen.getAllByRole("button", { name: "查看" })).toHaveLength(3));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(reads).toBe(2);
});

it("shows the scoped HR menu, follows an employment deep link and logs out from the shell", async () => {
  const rpc = mockScopedManagement();
  const logout = vi.spyOn(auth, "logout").mockImplementation(() => {});
  const { user, router } = renderAdminApp("/iam-admin/");
  try {
    await screen.findByRole("row", { name: /张三/ });
    const menu = within(screen.getByRole("menu"));
    for (const name of [/用户管理/, /职位管理/, /组织管理/, /组织责任/, /雇佣关系/]) {
      expect(menu.getByRole("menuitem", { name })).toBeVisible();
    }
    for (const name of [/应用管理/, /角色管理/, /会话管理/, /委托管理/, /审计日志/, /系统日志/]) {
      expect(menu.queryByRole("menuitem", { name })).not.toBeInTheDocument();
    }
    expect(screen.queryByRole("button", { name: /新建用户/ })).not.toBeInTheDocument();
    await user.click(within(screen.getByRole("row", { name: /张三/ })).getByRole("button", { name: "查看" }));
    const drawer = within(await screen.findByRole("dialog"));
    expect(await drawer.findByRole("button", { name: /状\s*态/ })).toBeDisabled();
    expect(drawer.queryByRole("tab", { name: "操作日志" })).not.toBeInTheDocument();
    await user.click(drawer.getByRole("link", { name: "财务经理 (FIN-001)" }));
    await waitFor(() =>
      expect(router.state.location).toMatchObject({ pathname: "/iam-admin/employments", search: "?employmentId=42" }),
    );
    const start = await screen.findByText("开始日", { exact: true });
    const employment = start.closest<HTMLElement>('[role="dialog"]');
    if (!employment) throw new Error("Expected the Employment detail drawer");
    expect(within(employment).getByText("2026-01-05")).toBeVisible();
    await user.click(within(employment).getByRole("button", { name: "关闭" }));
    expect(rpc.collectMutationRequests()).toEqual([]);

    await user.click(screen.getByText("人事管理员(hradmin)"));
    await user.click(await screen.findByText("退出登录", { exact: true }));
    expect(logout).toHaveBeenCalledTimes(1);
    const target = new URL(auth.buildLogoutRedirectUrl(), location.origin);
    expect(target.pathname).toBe("/sso/logout");
    expect(target.searchParams.get("redirectUrl")).toBe(`${location.origin}/iam-admin`);
  } finally {
    logout.mockRestore();
  }
});

it("only enables rehire after refreshing a disabled User to Pause and defaults to the Beijing date", async () => {
  vi.setSystemTime(new Date("2026-11-17T16:30:00Z"));
  let status = UserStatus.Disable;
  const rpc = mockScopedManagement({
    "admin.user.detail": () => ({
      ...hrAdminUserDetail,
      status,
      employments: [],
      allowedActions: {
        ...hrAdminUserDetail.allowedActions,
        changeStatus: { allowed: false, reason: "USER_NOT_HR_MANAGED" },
      },
    }),
    "admin.employment.create": () => ({ changed: true, result: { id: 101 } }),
  });
  try {
    const { user } = renderAdminApp(entry);
    const openUser = async () => {
      const row = await screen.findByRole("row", { name: /张三/ });
      await user.click(within(row).getByRole("button", { name: "查看" }));
      const drawer = within(await screen.findByRole("dialog"));
      await drawer.findByRole("region", { name: "雇佣信息" });
      return drawer;
    };
    let drawer = await openUser();
    expect(drawer.getByRole("button", { name: /状\s*态/ })).toBeDisabled();
    expect(drawer.getByRole("button", { name: /新增雇佣/ })).toBeDisabled();
    expect(rpc.collectMutationRequests()).toEqual([]);
    status = UserStatus.Pause;
    await user.click(drawer.getByRole("button", { name: "关闭" }));
    drawer = await openUser();
    await user.click(drawer.getByRole("button", { name: /新增雇佣/ }));
    const start = await screen.findByPlaceholderText("开始日");
    const formElement = start.closest<HTMLElement>('[role="dialog"]');
    if (!formElement) throw new Error("Expected an Employment form dialog");
    const form = within(formElement);
    await user.click(form.getAllByRole("combobox")[1]);
    await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
    await user.click(form.getAllByRole("combobox")[2]);
    await user.click(await screen.findByTitle("财务经理 (FIN-001)"));
    expect(form.getByPlaceholderText("开始日")).toHaveValue("2026-11-18");
    await user.click(form.getByRole("button", { name: /确\s*定/ }));
    await waitFor(() => expect(rpc.collectMutationRequests()).toHaveLength(1));
    expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
      {
        username: "zhangsan",
        orgCode: "ROOT-A",
        posCode: "FIN-001",
        isPrimary: false,
        description: null,
        startTime: "2026-11-18",
        endTime: null,
      },
    ]);
  } finally {
    vi.useRealTimers();
  }
});

describe("User mutations", () => {
  registerUserMutations();
  it("opens the created user, delivers the generated password and clears the configured attribute", async () => {
    const createRequests = mutation("create", {
      changed: true,
      result: {
        username: "created-user",
        user: { username: "created-user" },
        generatedPassword: "Initial123!",
      },
    });
    const updateRequests = mutation("update", { changed: true, result: null });
    server.use(
      http.get("*/rpc/admin.customAttribute.list", () =>
        HttpResponse.json([{ result: { data: [locationAttribute] } }]),
      ),
    );
    const { user, details } = renderPage({
      ...adminUserDetail,
      username: "created-user",
      customAttributeDefinitions: [{ ...locationAttribute, options: [] }],
      customAttributes: { office_location: "总部" },
    });
    await screen.findByText(adminUserSearchResult.result[0].name);
    await user.click(await screen.findByRole("button", { name: "新建用户" }));
    const form = await findModal("新建用户");
    fillField(form.getByRole("textbox", { name: "用户名" }), "submitted-user");
    fillField(form.getByRole("textbox", { name: "姓名" }), "新用户");
    await user.click(form.getAllByRole("combobox")[0]);
    await user.click(await screen.findByText("正式员工", { selector: ".ant-select-item-option-content" }));
    fillField(await form.findByRole("textbox", { name: "办公地点" }), "总部");
    await user.click(form.getByRole("button", { name: "确 定" }));
    expect(await screen.findByText("Initial123!")).toBeVisible();
    await waitFor(() => expect(details).toHaveBeenCalledTimes(1));
    expect(decodeURIComponent(details.mock.calls[0][0].request.url)).toContain("created-user");
    await user.click(screen.getByRole("button", { name: "复制密码" }));
    expect(await navigator.clipboard.readText()).toBe("Initial123!");
    await user.click(screen.getByRole("button", { name: "我已复制" }));
    await waitFor(() => expect(screen.queryByText("Initial123!")).not.toBeInTheDocument());
    const detail = within(await screen.findByRole("region", { name: "基本信息" }));
    expect(await detail.findByText("总部")).toBeVisible();
    expect(createRequests).toMatchObject([{ "0": { customAttributes: { office_location: "总部" } } }]);
    await user.click(await screen.findByRole("button", { name: /编\s*辑/ }));
    const profile = within(screen.getByRole("region", { name: "基本信息" }));
    const location = await profile.findByRole("textbox", { name: "办公地点" });
    expect(location).toHaveValue("总部");
    await user.clear(location);
    await user.click(profile.getByRole("button", { name: /保\s*存/ }));
    await waitFor(() =>
      expect(updateRequests).toEqual([
        {
          "0": { username: "created-user", data: { customAttributes: { office_location: null } } },
        },
      ]),
    );
  });

  it("saves only edited fields in the detail and refreshes the detail and list", async () => {
    const requests = mutation("update", { changed: true, result: null });
    const { user, searches, details } = renderPage();
    const form = await openEdit(user);
    const searchesBeforeSubmit = searches.mock.calls.length;
    fillField(form.getByRole("textbox", { name: "姓名" }), "  新姓名  ");
    await user.click(form.getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("更新成功")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { username: adminUserDetail.username, data: { name: "新姓名" } } }]);
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    await waitFor(() => expect(form.queryByRole("textbox", { name: "姓名" })).not.toBeInTheDocument());
    await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(searches.mock.calls.length).toBeGreaterThan(searchesBeforeSubmit));
  });

  it.each([false, true])(
    "refreshes committed creation with explicit password=%s and explains missing generated credentials",
    async (explicitPassword) => {
      const requests = mutation("create", null, true);
      const { user, details } = renderPage();
      await user.click(await screen.findByRole("button", { name: "新建用户" }));
      const form = await findModal("新建用户");
      fillField(form.getByRole("textbox", { name: "用户名" }), "new-user");
      fillField(form.getByRole("textbox", { name: "姓名" }), "新用户");
      if (explicitPassword) fillField(form.getByLabelText("初始密码"), "Explicit123!");
      await user.click(form.getAllByRole("combobox")[0]);
      await user.click(
        await screen.findByText("正式员工", {
          selector: ".ant-select-item-option-content",
        }),
      );
      await user.click(form.getByRole("button", { name: "确 定" }));
      expect(await screen.findByRole("alert")).toHaveTextContent("操作已生效，但后续处理失败");
      await waitFor(() => expect(details).toHaveBeenCalledTimes(1));
      expect(screen.getByRole("alert")).toHaveTextContent("修复");
      if (explicitPassword) {
        expect(screen.getByRole("alert")).not.toHaveTextContent("初始密码未能交付");
      } else {
        expect(screen.getByRole("alert")).toHaveTextContent("初始密码未能交付");
        expect(screen.getByRole("alert")).toHaveTextContent("请先修复，再主动重置密码");
      }
      expect(requests).toHaveLength(1);
      expect(screen.queryByText("用户创建成功 — 初始密码")).not.toBeInTheDocument();
    },
  );
  it.each(["update", "resetPassword"])(
    "refreshes %s committed failure and retains its warning without replay",
    async (procedure) => {
      const requests = mutation(procedure, null, true);
      const { user, details } = renderPage();
      if (procedure === "update") {
        const form = await openEdit(user);
        fillField(form.getByRole("textbox", { name: "姓名" }), `${adminUserDetail.name}更新`);
        await user.click(form.getByRole("button", { name: /保\s*存/ }));
      } else {
        await user.click((await screen.findAllByText("查看"))[0]);
        await user.click(await screen.findByRole("button", { name: "重置密码" }));
        await confirmModal(`重置 ${adminUserDetail.name} 的密码？`, /重\s*置/);
      }
      expect(await screen.findByRole("alert")).toHaveTextContent("操作已生效，但后续处理失败");
      await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("alert")).toHaveTextContent("修复");
      expect(requests).toHaveLength(1);
      expect(screen.queryByText("新密码已生成")).not.toBeInTheDocument();
    },
  );
  it("delivers the reset result password and refreshes the detail", async () => {
    const requests = mutation("resetPassword", {
      changed: true,
      result: "Reset123!",
    });
    const { user, details } = renderPage();
    await user.click((await screen.findAllByText("查看"))[0]);
    await user.click(await screen.findByRole("button", { name: "重置密码" }));
    await confirmModal(`重置 ${adminUserDetail.name} 的密码？`, /重\s*置/);
    expect(await screen.findByText("Reset123!")).toBeInTheDocument();
    await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
    expect(requests).toHaveLength(1);
    await user.click(screen.getByRole("button", { name: "复制密码" }));
    const copiedPassword = await navigator.clipboard.readText();
    expect(copiedPassword).toBe("Reset123!");
    await user.click(screen.getByRole("button", { name: "我已复制" }));
    await waitFor(() => expect(screen.queryByText("Reset123!")).not.toBeInTheDocument());
  });
});

it("keeps the user visible after a rejected status update and deletion", async () => {
  const statusError = "用户状态已变化，请刷新后重试";
  const deleteError = "当前用户无法删除";
  const rpc = mockAdminRpc({
    "admin.user.updateStatus": () => rpcFailure(409, undefined, statusError),
    "admin.user.delete": () => rpcFailure(409, undefined, deleteError),
  });
  server.use(rpc.handler);
  const { user } = render(<UsersPage />);
  const row = within(await screen.findByRole("row", { name: /张三/ }));
  await user.click(row.getByRole("button", { name: "查看" }));
  const drawer = within(await screen.findByRole("dialog"));
  const writes = () => rpc.collectMutationRequests().map(({ procedure }) => procedure);
  const expectUnchangedDrawer = () => {
    expect(drawer.getByRole("region", { name: "基本信息" })).toBeVisible();
    expect(screen.queryByText(/操作已生效，但后续处理失败/)).not.toBeInTheDocument();
    expect(rpc.requests.filter(({ procedure }) => procedure === "admin.user.detail")).toHaveLength(1);
  };

  await user.click(await drawer.findByRole("button", { name: /状\s*态/ }));
  await user.click(await screen.findByText("切为「暂停」"));
  expect(await screen.findByText(statusError)).toBeVisible();
  expectUnchangedDrawer();
  expect(writes()).toEqual(["admin.user.updateStatus"]);

  await user.click(await drawer.findByRole("button", { name: /删\s*除/ }));
  expect(writes()).toEqual(["admin.user.updateStatus"]);
  await confirmModal(`删除用户 ${adminUserDetail.name}？`);
  expect(await screen.findByText(deleteError)).toBeVisible();
  expectUnchangedDrawer();
  expect(writes()).toEqual(["admin.user.updateStatus", "admin.user.delete"]);
});
