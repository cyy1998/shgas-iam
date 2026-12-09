import EmploymentsPage from "@admin/pages/employments";
import { EmploymentStatus, getEmploymentDate } from "@iam/contracts-core";
import { expect, it, vi } from "vitest";
import { confirmModal } from "~admin/test/mocks/factories";
import {
  adminEmploymentSearchResult,
  adminUserSearchResult,
  createHrEmploymentAllowedActions,
  hrAdminEmploymentDetail,
  responsibilityAssignment,
} from "~admin/test/mocks/fixtures";
import { rpcFailure } from "~admin/test/mocks/rpc";
import { mockScopedManagement } from "~admin/test/mocks/scoped-management";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle, renderAdminApp } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
registerAdminAppLifecycle();
const path = "/iam-admin/employments";

type User = ReturnType<typeof renderAdminApp>["user"];

function fill(input: HTMLElement, value: string) {
  fireEvent.change(input, { target: { value } });
}

async function openRow() {
  const row = within(await screen.findByRole("row", { name: /张三/ }));
  expect(row.queryByRole("button", { name: /转\s*岗|暂\s*停/ })).not.toBeInTheDocument();
  fireEvent.click(row.getByRole("button", { name: "查看" }));
  const drawer = within(await screen.findByRole("dialog"));
  await drawer.findByRole("region", { name: "基本信息" });
  return drawer;
}

async function pickDay(user: User, date: string) {
  const cells = await screen.findAllByTitle(date, { exact: true });
  const cell = cells.find((element) => element.classList.contains("ant-picker-cell-in-view"));
  if (!cell) throw new Error(`Date picker did not show ${date}`);
  await user.click(cell);
}

it("filters by scope and protects the date range before creating a pending Employment", {
  timeout: 15000,
}, async () => {
  vi.setSystemTime(new Date("2090-03-01T16:30:00Z"));
  const pending = {
    ...hrAdminEmploymentDetail,
    status: EmploymentStatus.Pending,
    startTime: "2090-03-03",
    endTime: "2090-03-10",
    allowedActions: createHrEmploymentAllowedActions(EmploymentStatus.Pending, true),
  };
  let created = false;
  const rpc = mockScopedManagement({
    "admin.employment.search": () => (created ? { result: [pending], total: 1 } : adminEmploymentSearchResult),
    "admin.employment.detail": () => pending,
    "admin.user.search": () => adminUserSearchResult,
    "admin.employment.create": () => {
      created = true;
      return { changed: true, result: { id: pending.id } };
    },
  });
  const searches = () =>
    rpc.requests.filter(({ procedure }) => procedure === "admin.employment.search").map(({ input }) => input);
  try {
    const { user } = render(<EmploymentsPage />);
    await screen.findByRole("cell", { name: /张三/ }, { timeout: 3000 });
    const active = [EmploymentStatus.Enable, EmploymentStatus.Pause, EmploymentStatus.Pending];
    expect(searches()[0]).toMatchObject({ conditions: { exactConditions: { statuses: active } } });
    await user.click(screen.getByRole("combobox", { name: "雇佣状态" }));
    await user.click(await screen.findByTitle("结束", { exact: true }));
    const search = screen.getByRole("searchbox", { name: "搜索雇佣用户" });
    fill(search, " 张三 ");
    await user.type(search, "{Enter}");
    await user.click(screen.getByRole("combobox", { name: "主岗筛选" }));
    await user.click(await screen.findByTitle("非主岗", { exact: true }));
    await waitFor(() =>
      expect(searches().at(-1)).toMatchObject({
        conditions: {
          fuzzyConditions: { userText: "张三" },
          exactConditions: { statuses: [EmploymentStatus.Disable], isPrimary: false },
        },
      }),
    );
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() =>
      expect(searches().at(-1)).toMatchObject({
        conditions: { fuzzyConditions: {}, exactConditions: { statuses: active } },
      }),
    );
    await user.click(screen.getByRole("button", { name: /新增雇佣/ }));
    const dialog = within(await screen.findByRole("dialog"));
    fill((await dialog.findAllByRole("combobox"))[0], "李");
    const disabled = await screen.findByTitle(/王五.*wangwu/);
    expect(disabled).toHaveAttribute("aria-disabled", "true");
    expect(await screen.findByTitle(/张三.*zhangsan/)).not.toHaveAttribute("aria-disabled", "true");
    await user.click(await screen.findByTitle(/李四.*lisi/));
    await user.click(dialog.getAllByRole("combobox")[1]);
    await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
    expect(screen.queryByText("范围外根")).not.toBeInTheDocument();
    await user.click(dialog.getByRole("combobox", { name: "岗位" }));
    await user.click(await screen.findByTitle("财务经理 (FIN-001)"));
    const start = dialog.getByPlaceholderText("开始日");
    const end = dialog.getByPlaceholderText("截止日");
    expect(start).toHaveValue("2090-03-02");
    await user.click(start);
    await pickDay(user, pending.startTime);
    await pickDay(user, pending.startTime);
    expect(end).toHaveValue(pending.startTime);
    const submit = dialog.getByRole("button", { name: /确\s*定/ });
    await user.click(submit);
    expect(await dialog.findByText("开始日必须早于截止日")).toBeInTheDocument();
    expect(rpc.collectMutationRequests()).toEqual([]);
    await user.click(start);
    await pickDay(user, pending.startTime);
    await pickDay(user, pending.endTime);
    await user.click(submit);
    expect(await screen.findByRole("cell", { name: "未启用" })).toBeVisible();
    expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
      {
        username: "lisi",
        orgCode: "ROOT-A",
        posCode: "FIN-001",
        isPrimary: false,
        description: null,
        startTime: pending.startTime,
        endTime: pending.endTime,
      },
    ]);
    const detail = await openRow();
    expect(detail.getByText(pending.startTime)).toBeVisible();
    expect(detail.getByText(pending.endTime)).toBeVisible();
    expect(detail.getByRole("button", { name: "暂停" })).toBeEnabled();
  } finally {
    vi.useRealTimers();
  }
});

it("validates and retries a transfer across granted roots", async () => {
  let attempts = 0;
  let transferred = false;
  const ended = {
    ...hrAdminEmploymentDetail,
    status: EmploymentStatus.Disable,
    endTime: "2026-08-24",
    allowedActions: createHrEmploymentAllowedActions(EmploymentStatus.Disable, true),
  };
  const rpc = mockScopedManagement({
    "admin.employment.detail": () => (transferred ? ended : hrAdminEmploymentDetail),
    "admin.employment.search": () => (transferred ? { result: [ended], total: 1 } : adminEmploymentSearchResult),
    "admin.employment.transfer": () => {
      if (++attempts === 1) return rpcFailure(409, undefined, "用户已停用，不能新增任职或转岗");
      transferred = true;
      return { changed: true, result: { id: 100 } };
    },
  });
  const { user, router } = renderAdminApp(path);
  const drawer = await openRow();
  await user.click(drawer.getByRole("button", { name: /转\s*岗/ }));
  const date = await screen.findByLabelText("新任职截止日");
  const dialogElement = date.closest<HTMLElement>('[role="dialog"]');
  if (!dialogElement) throw new Error("Expected a Transfer dialog");
  const form = within(dialogElement);
  await user.click(form.getAllByRole("combobox")[0]);
  await waitFor(() => expect(screen.getByText("授权根 A (ROOT-A)", { exact: true })).toBeVisible());
  await user.click(screen.getByText("授权根 B (ROOT-B)", { exact: true }));
  expect(screen.queryByText("范围外根")).not.toBeInTheDocument();
  await user.click(form.getAllByRole("combobox")[1]);
  await user.click(await screen.findByTitle("财务经理 (FIN-001)"));
  const submit = form.getByRole("button", { name: /确\s*定/ });
  fireEvent.click(submit);
  expect(await form.findAllByText("请选择新任职是否为主任职")).not.toHaveLength(0);
  expect(rpc.collectMutationRequests()).toEqual([]);
  await user.click(form.getByRole("radio", { name: "主任职" }));
  fill(date, getEmploymentDate(new Date()));
  fireEvent.click(submit);
  expect(await form.findByText("新任职截止日须晚于转岗当天")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);
  fill(date, "2090-04-01");
  fireEvent.click(submit);
  expect(await screen.findByText("用户已停用，不能新增任职或转岗")).toBeVisible();
  expect(date).toHaveValue("2090-04-01");
  expect(rpc.collectMutationRequests()).toHaveLength(1);
  fireEvent.click(submit);
  await waitFor(() => expect(drawer.getByRole("button", { name: /转\s*岗/ })).toBeDisabled());
  expect(rpc.collectMutationRequests()).toHaveLength(2);
  expect(rpc.collectMutationRequests().slice(-1)).toMatchObject([
    {
      procedure: "admin.employment.transfer",
      input: {
        id: 42,
        data: {
          newOrgCode: "ROOT-B",
          newPosCode: "FIN-001",
          isPrimary: true,
          endTime: "2090-04-01",
        },
      },
    },
  ]);
  fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  const endedRow = within(await screen.findByRole("row", { name: /张三/ }));
  expect(endedRow.getByRole("button", { name: "查看" })).toBeEnabled();
  expect(endedRow.queryByRole("button", { name: /转\s*岗|暂\s*停/ })).not.toBeInTheDocument();
  await act(async () => router.navigate("/positions"));
  const row = within(await screen.findByRole("row", { name: /财务经理/ }));
  expect(row.getByRole("cell", { name: "2" })).toBeVisible();
  expect(row.queryByRole("link")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /新建岗位/ })).not.toBeInTheDocument();
});

it("loads scoped audit history on demand and keeps the description draft through the tab visit", async () => {
  let description = "原任职备注";
  const rpc = mockScopedManagement({
    "admin.employment.detail": () => ({ ...hrAdminEmploymentDetail, description }),
    "admin.employment.update": ({ data }) => {
      if (data.description?.trim() === description) return { changed: false, result: null };
      if (data.description?.trim() === "拒绝保存") return rpcFailure(409, undefined, "备注修改被拒绝");
      if ("description" in data) description = data.description ?? "";
      return { changed: true, result: null };
    },
    "admin.audit.search": () => ({ result: [], total: 0 }),
  });
  const { user } = render(<EmploymentsPage />);
  const drawer = await openRow();
  const edit = async () => user.click(await drawer.findByRole("button", { name: /^编\s*辑$/ }));
  const note = () => drawer.getByRole("textbox", { name: "备注" });
  const audit = () =>
    rpc.requests.filter(({ procedure }) => procedure === "admin.audit.search").map(({ input }) => input);
  await edit();
  fill(note(), "待保存备注");
  expect(audit()).toEqual([]);
  await user.click(drawer.getByRole("tab", { name: "操作日志" }));
  await waitFor(() =>
    expect(audit()).toEqual([{ pageNum: 1, pageSize: 10, conditions: { targetType: "employment", targetId: 42 } }]),
  );
  await user.click(drawer.getByRole("tab", { name: "任职信息" }));
  expect(note()).toHaveValue("待保存备注");
  await user.click(drawer.getByRole("button", { name: /^取\s*消$/ }));
  await confirmModal("放弃未保存的修改？", "放弃修改");
  await edit();
  expect(note()).toHaveValue("原任职备注");
  expect(rpc.collectMutationRequests()).toEqual([]);
  fill(note(), "  原任职备注  ");
  fireEvent.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  expect(await screen.findByText("无需修改")).toBeVisible();
  await edit();
  fill(note(), "拒绝保存");
  await user.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  expect(await screen.findByText("备注修改被拒绝")).toBeVisible();
  expect(note()).toHaveValue("拒绝保存");
  expect(rpc.requests.filter(({ procedure }) => procedure === "admin.employment.detail")).toHaveLength(2);
  expect(rpc.collectMutationRequests()).toHaveLength(2);
  fill(note(), "  更新任职备注  ");
  await user.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  await waitFor(() => expect(drawer.getByText("更新任职备注", { selector: ":not(textarea)" })).toBeVisible());
  expect(rpc.collectMutationRequests().slice(-1)).toMatchObject([
    { procedure: "admin.employment.update", input: { id: 42, data: { description: "  更新任职备注  " } } },
  ]);
  await edit();
  fill(note(), "");
  fireEvent.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  await waitFor(() =>
    expect(rpc.collectMutationRequests().at(-1)).toMatchObject({ input: { id: 42, data: { description: null } } }),
  );
  await drawer.findByRole("button", { name: /^编\s*辑$/ });
  expect(drawer.queryByText("更新任职备注")).not.toBeInTheDocument();
});

it.each([false, true])("refreshes authoritative dates after an edit (clear start date %s)", async (clearStart) => {
  let changed = false;
  const old = { ...hrAdminEmploymentDetail, startTime: "2026-01-05", endTime: "2026-02-01" };
  const latest = {
    ...old,
    status: EmploymentStatus.Disable,
    startTime: clearStart ? null : old.startTime,
    endTime: "2026-02-07",
    allowedActions: createHrEmploymentAllowedActions(EmploymentStatus.Disable, false),
  };
  const rpc = mockScopedManagement({
    "admin.employment.detail": () => (changed ? latest : old),
    "admin.employment.search": () => (changed ? { result: [], total: 0 } : adminEmploymentSearchResult),
    "admin.employment.update": () => {
      changed = true;
      return { changed: true, result: null };
    },
  });
  const { user } = render(<EmploymentsPage />);
  const drawer = await openRow();
  const edit = () => drawer.getByRole("button", { name: /^编\s*辑$/ });
  const save = () => fireEvent.click(drawer.getByRole("button", { name: /^保\s*存$/ }));
  await user.click(edit());
  save();
  const reopen = await drawer.findByRole("button", { name: /^编\s*辑$/ });
  expect(reopen).toBeEnabled();
  expect(rpc.collectMutationRequests()).toEqual([]);
  await user.click(reopen);
  const start = drawer.getByPlaceholderText("开始日");
  const end = drawer.getByPlaceholderText("截止日");
  expect(start).toHaveValue(old.startTime);
  expect(end).toHaveValue(old.endTime ?? "");
  const date = clearStart ? start : end;
  await user.click(date);
  await user.click(await screen.findByText(clearStart ? "清空开始日" : "清空截止日"));
  expect(date).toHaveValue("");
  save();
  await waitFor(() => expect(rpc.collectMutationRequests()).toHaveLength(1));
  expect(await drawer.findByText(latest.endTime)).toBeVisible();
  expect(drawer.queryByRole("button", { name: /^编\s*辑$/ })?.matches(":enabled") ?? false).toBe(false);
  await waitFor(() => expect(screen.queryByRole("row", { name: /张三.*查看/ })).not.toBeInTheDocument());
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual([
    { id: 42, data: clearStart ? { startTime: null } : { endTime: null } },
  ]);
});

it("retains a cleared creation draft after rejection and refreshes committed creation without replay", async () => {
  let attempts = 0;
  const created = { ...hrAdminEmploymentDetail, user: { ...hrAdminEmploymentDetail.user, name: "新任职用户" } };
  const rpc = mockScopedManagement({
    "admin.employment.search": () => (attempts === 2 ? { result: [created], total: 1 } : adminEmploymentSearchResult),
    "admin.employment.create": () =>
      ++attempts === 1
        ? rpcFailure(409, undefined, "用户已停用，不能新增任职或转岗")
        : { changed: true, result: { id: created.id } },
  });
  const { user } = render(<EmploymentsPage />);
  await user.click(await screen.findByRole("button", { name: /新增雇佣/ }));
  const form = within(await screen.findByRole("dialog"));
  fill(form.getAllByRole("combobox")[0], "李");
  await user.click(await screen.findByTitle(/李四.*lisi/));
  await user.click(form.getAllByRole("combobox")[1]);
  await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
  await user.click(form.getByRole("combobox", { name: "岗位" }));
  await user.click(await screen.findByTitle("财务经理 (FIN-001)"));
  await user.click(form.getByPlaceholderText("开始日"));
  fireEvent.click(await screen.findByText("清空开始日"));
  fill(form.getByRole("textbox", { name: "备注" }), "保留备注");
  const submit = form.getByRole("button", { name: /确\s*定/ });
  fireEvent.click(submit);
  expect(await screen.findByText("用户已停用，不能新增任职或转岗")).toBeVisible();
  expect(form.getByRole("textbox", { name: "备注" })).toHaveValue("保留备注");
  expect(form.getByPlaceholderText("开始日")).toHaveValue("");
  expect(rpc.collectMutationRequests()).toHaveLength(1);
  fireEvent.click(submit);
  expect(await screen.findByRole("cell", { name: /新任职用户/ })).toBeVisible();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(rpc.collectMutationRequests().map(({ input }) => input)).toEqual(
    Array.from({ length: 2 }, () => ({
      username: "lisi",
      orgCode: "ROOT-A",
      posCode: "FIN-001",
      isPrimary: false,
      description: "保留备注",
      startTime: null,
      endTime: null,
    })),
  );
});

it("replaces role names and the draft when selecting another employment", async () => {
  const first = {
    ...hrAdminEmploymentDetail,
    description: "第一段任职备注",
    roles: ["app:reader", "other:reader"],
    roleNames: { "app:reader": "读取角色", "other:reader": "读取角色" },
  };
  const second = {
    ...hrAdminEmploymentDetail,
    id: 43,
    description: "第二段任职备注",
    user: { ...hrAdminEmploymentDetail.user, name: "李四" },
    roles: ["app:editor"],
    roleNames: { "app:editor": "编辑角色" },
  };
  const rpc = mockScopedManagement({
    "admin.employment.search": () => ({ result: [first, second], total: 2 }),
    "admin.employment.detail": ({ id }) => (id === 42 ? first : second),
    "admin.organizationResponsibility.searchAssignments": () => ({ items: [responsibilityAssignment], total: 1 }),
  });
  render(<EmploymentsPage />);
  const initial = await openRow();
  expect(initial.getAllByText("读取角色")).toHaveLength(2);
  expect(initial.queryByText("app:reader")).not.toBeInTheDocument();
  const responsibility = within(initial.getByRole("region", { name: "组织责任" }));
  expect(await responsibility.findByRole("link", { name: "财务部" })).toHaveAttribute(
    "href",
    "/organization-responsibilities/assignments?employment=42&lifecycle=open&assignment=101",
  );
  expect(responsibility.getByRole("link", { name: "查看全部组织责任" })).toHaveAttribute(
    "href",
    "/organization-responsibilities/assignments?employment=42&lifecycle=open",
  );
  expect(responsibility.queryByText("#101")).not.toBeInTheDocument();
  expect(rpc.requests.find(({ procedure }) => procedure.endsWith("searchAssignments"))?.input).toEqual({
    employmentId: 42,
    lifecycle: "open",
    limit: 20,
  });
  fireEvent.click(initial.getByRole("button", { name: /^编\s*辑$/ }));
  fill(initial.getByRole("textbox", { name: "备注" }), "未保存");
  fireEvent.click(initial.getByRole("button", { name: "关闭" }));
  const row = within(screen.getByRole("row", { name: /李四/ }));
  fireEvent.click(row.getByRole("button", { name: "查看" }));
  const current = within(await screen.findByRole("dialog"));
  fireEvent.click(await current.findByRole("button", { name: /^编\s*辑$/ }));
  expect(current.getByRole("textbox", { name: "备注" })).toHaveValue("第二段任职备注");
  expect(current.queryByText("读取角色")).not.toBeInTheDocument();
  expect(current.getByText("编辑角色")).toBeVisible();
  expect(rpc.collectMutationRequests()).toEqual([]);
});

it("guards closing, navigation and reload when an employment draft is dirty", async () => {
  const rpc = mockScopedManagement();
  const { router } = render(<EmploymentsPage />, { initialEntry: "/employments", path: "/employments" });
  const drawer = await openRow();
  fireEvent.click(await drawer.findByRole("button", { name: /^编\s*辑$/ }));
  const note = drawer.getByRole("textbox", { name: "备注" });
  fill(note, "待确认的备注");
  fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  await confirmModal("放弃未保存的修改？", "继续编辑");
  expect(note).toHaveValue("待确认的备注");
  await waitFor(() => expect(screen.queryByText("放弃未保存的修改？")).not.toBeInTheDocument());

  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);

  await act(async () => router.navigate("/positions"));
  expect(router.state.location.pathname).toBe("/employments");
  await confirmModal("放弃未保存的修改？", "放弃修改");
  await waitFor(() => expect(router.state.location.pathname).toBe("/positions"));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(rpc.collectMutationRequests()).toEqual([]);
});
