import { EmploymentStatus, UserStatus } from "@iam/contracts-core";
import { expect, it } from "vitest";
import { confirmModal, fillField } from "~admin/test/mocks/factories";
import {
  adminUserDetail,
  adminUsers,
  createHrEmploymentAllowedActions,
  hrAdminUserDetail,
  responsibilityAssignment,
} from "~admin/test/mocks/fixtures";
import { rpcFailure } from "~admin/test/mocks/rpc";
import { act, fireEvent, screen, setTestAccess, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { renderUsers } from "./user-journey";

registerMswLifecycle();

const user = adminUserDetail;
const employment = user.employments[0];
const done = { changed: true, result: null };
const noChange = { ...done, changed: false };
const denied = { allowed: false, reason: "ACTION_NOT_GRANTED" } as const;

async function openUser(name = user.name) {
  fireEvent.click(
    within(await screen.findByRole("row", { name: new RegExp(name) })).getByRole("button", { name: "查看" }),
  );
  const drawer = within(await screen.findByRole("dialog"));
  await drawer.findByRole("region", { name: "基本信息" });
  return drawer;
}

it("keeps profile drafts across tabs and guards closing, navigation and pending saves", async () => {
  const { promise, resolve } = Promise.withResolvers<typeof done>();
  const {
    calls,
    router,
    collectMutationRequests,
    user: operator,
  } = renderUsers({ "admin.user.update": () => promise });
  let drawer = await openUser();
  expect(drawer.getByRole("button", { name: /新增雇佣/ })).toBeEnabled();
  const edit = () => fireEvent.click(drawer.getByRole("button", { name: /^编\s*辑$/ }));
  const close = () => fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  const name = () => drawer.getByRole("textbox", { name: "姓名" });
  edit();
  fillField(name(), "未保存");
  fireEvent.click(drawer.getByRole("tab", { name: "操作日志" }));
  fireEvent.click(drawer.getByRole("tab", { name: "用户信息" }));
  expect(name()).toHaveValue("未保存");
  close();
  await confirmModal("放弃未保存的修改？", "继续编辑");
  expect(name()).toHaveValue("未保存");
  await waitFor(() =>
    expect(screen.queryByText("放弃未保存的修改？", { selector: ".ant-modal-title" })).not.toBeInTheDocument(),
  );

  fillField(name(), user.name);
  close();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  drawer = await openUser();
  edit();
  fillField(name(), "已保存");
  fireEvent.click(screen.getByRole("button", { name: /^保\s*存$/ }));
  try {
    await waitFor(() =>
      expect(calls("admin.user.update")).toEqual([{ username: user.username, data: { name: "已保存" } }]),
    );
    expect(screen.queryByRole("button", { name: "关闭" })).not.toBeInTheDocument();
  } finally {
    resolve(done);
  }
  fireEvent.click(await screen.findByRole("button", { name: "关闭" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  drawer = await openUser();
  edit();
  fillField(name(), "离开前草稿");
  const unload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(unload);
  expect(unload.defaultPrevented).toBe(true);
  await act(async () => router.navigate("/employments"));
  expect(router.state.location.pathname).toBe("/users");
  await operator.click(await screen.findByRole("button", { name: "放弃修改" }));
  await waitFor(() => expect(router.state.location.pathname).toBe("/employments"));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(collectMutationRequests()).toHaveLength(1);
});

it("refreshes status changes and no-ops, then closes the drawer after deletion", async () => {
  let status = UserStatus.Enable;
  let statusWrites = 0;
  let deleted = false;
  const {
    calls,
    collectMutationRequests,
    user: operator,
  } = renderUsers({
    "admin.user.detail": () =>
      deleted
        ? rpcFailure(404, undefined, "用户不存在")
        : { ...user, status, name: statusWrites === 3 ? "已刷新用户" : user.name, employments: [] },
    "admin.user.updateStatus": (input) => {
      status = input.status;
      return [done, noChange, done][statusWrites++];
    },
    "admin.user.delete": () => {
      deleted = true;
      return done;
    },
  });
  const drawer = await openUser();
  const change = async (label: string) => {
    const button = await waitFor(() => {
      const candidate = drawer.getByRole("button", { name: /状\s*态/ });
      expect(candidate).toBeEnabled();
      return candidate;
    });
    await operator.click(button);
    await operator.click(await screen.findByRole("menuitem", { name: `切为「${label}」` }));
  };
  await operator.click(drawer.getByRole("button", { name: /状\s*态/ }));
  expect(await screen.findByText("切为「停用」")).toBeVisible();
  expect(screen.queryByText("切为「正常」")).not.toBeInTheDocument();
  await operator.click(screen.getByRole("menuitem", { name: "切为「暂停」" }));
  expect(await screen.findByText("状态已更新")).toBeVisible();
  await waitFor(() => expect(calls("admin.user.detail")).toHaveLength(2));
  expect(await drawer.findByText("暂停", { selector: ".ant-drawer-title .ant-tag" })).toBeVisible();
  await change("正常");
  expect(await screen.findByText("状态无需修改")).toBeVisible();
  await waitFor(() => expect(calls("admin.user.detail")).toHaveLength(3));
  expect(await drawer.findByText("正常", { selector: ".ant-drawer-title .ant-tag" })).toBeVisible();
  await change("停用");
  expect(await drawer.findByText("已刷新用户", { selector: ".ant-descriptions-item-content" })).toBeVisible();
  expect(calls("admin.user.updateStatus")).toEqual(
    [UserStatus.Pause, UserStatus.Enable, UserStatus.Disable].map((status) => ({ username: user.username, status })),
  );

  fireEvent.click(drawer.getByRole("button", { name: /删\s*除/ }));
  expect(collectMutationRequests()).toHaveLength(3);
  await confirmModal("删除用户 已刷新用户？");
  expect(await screen.findByText("已删除")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(calls("admin.user.delete")).toEqual([{ username: user.username }]);
  expect(calls("admin.user.detail")).toHaveLength(4);
});

it.each([false, true])("reports resignation outcomes and refresh errors (refresh failure=%s)", async (refreshFails) => {
  let attempts = 0;
  if (!refreshFails) setTestAccess({ canAccessUser: true, canAccessEmployment: true });
  const restricted = {
    editProfile: denied,
    resetPassword: denied,
    unlinkWecom: denied,
    changeStatus: denied,
    delete: denied,
  };
  const allowedActions = refreshFails ? user.allowedActions : { ...user.allowedActions, ...restricted };
  const steps = refreshFails
    ? ([[done, "详情暂不可用"]] as const)
    : ([
        [rpcFailure(409, undefined, "离职资格已变化"), "离职资格已变化"],
        [done, "离职已完成"],
        [noChange, "已处于离职状态，无需修改"],
      ] as const);
  const { calls } = renderUsers({
    "admin.user.detail": () => {
      if (attempts === 1 && refreshFails) return rpcFailure(503, undefined, "详情暂不可用");
      if (attempts < 2) return { ...user, allowedActions };
      return {
        ...user,
        allowedActions,
        status: UserStatus.Disable,
        employments: [],
      };
    },
    "admin.employment.resignUser": () => steps[attempts++][0],
  });
  const drawer = await openUser();
  if (!refreshFails) expect(drawer.getByRole("button", { name: /^编\s*辑$/ })).toBeDisabled();
  const title = `办理用户 ${user.name} 离职？`;
  for (const [index, [, feedback]] of steps.entries()) {
    fireEvent.click(drawer.getByRole("button", { name: /离\s*职/ }));
    await confirmModal(title);
    expect(await screen.findByText(feedback)).toBeVisible();
    await waitFor(() => expect(screen.queryByText(title)).not.toBeInTheDocument());
    expect(calls("admin.user.detail")).toHaveLength(refreshFails ? 2 : Math.max(1, index + 1));
    if (feedback === "离职资格已变化") {
      expect(drawer.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.queryByText("离职已完成")).not.toBeInTheDocument();
    }
  }
  expect(calls("admin.employment.resignUser")).toEqual(steps.map(() => ({ username: user.username })));
});

it("revokes only the selected external WeCom binding and replaces roles when another user opens", async () => {
  const binding = (id: number) => ({ id, maskedOpenId: `••••${id}`, createTime: user.createTime });
  let unlinked = false;
  const { collectMutationRequests } = renderUsers({
    "admin.user.search": () => ({ result: adminUsers.slice(0, 2), total: 2 }),
    "admin.user.detail": ({ username }) =>
      username === user.username
        ? { ...user, wxId: "member-id", externalWecomBindings: unlinked ? [binding(34)] : [binding(12), binding(34)] }
        : { ...user, ...adminUsers[1], roles: ["iam:reader"], roleNames: { "iam:reader": "读取角色" } },
    "admin.user.unlinkWecomExternalBinding": () => {
      unlinked = true;
      return done;
    },
  });
  const drawer = await openUser();
  expect(drawer.getByText("系统管理员")).toBeVisible();
  fireEvent.click(drawer.getByRole("button", { name: "解除非本企业企微绑定 #12" }));
  await confirmModal(`解除 ${user.name} 的企业微信绑定？`, "确认解绑");
  await waitFor(() =>
    expect(drawer.queryByRole("button", { name: "解除非本企业企微绑定 #12" })).not.toBeInTheDocument(),
  );
  expect(drawer.getByRole("button", { name: "解除非本企业企微绑定 #34" })).toBeEnabled();
  expect(drawer.getByRole("button", { name: "解除企业微信绑定" })).toBeEnabled();
  expect(collectMutationRequests().map(({ procedure, input }) => ({ procedure, input }))).toEqual([
    { procedure: "admin.user.unlinkWecomExternalBinding", input: { username: user.username, bindingId: 12 } },
  ]);
  fireEvent.click(drawer.getByRole("button", { name: "关闭" }));
  const next = await openUser(adminUsers[1].name);
  expect(next.getByText("读取角色")).toBeVisible();
  expect(next.queryByText("系统管理员")).not.toBeInTheDocument();
});

it("keeps employment history read-only and exits an edit when row actions withdraw profile permission", async () => {
  let isPrimary = true;
  let paused = false;
  const { calls, collectMutationRequests } = renderUsers({
    "admin.organizationResponsibility.searchAssignments": ({ employmentId }) => ({
      items: employmentId === employment.id ? [responsibilityAssignment] : [],
      total: 0,
      nextCursor: null,
    }),
    "admin.user.detail": () => ({
      ...hrAdminUserDetail,
      status: UserStatus.Disable,
      allowedActions: {
        ...hrAdminUserDetail.allowedActions,
        editProfile: paused ? denied : user.allowedActions.editProfile,
      },
      employments: [
        {
          ...employment,
          isPrimary,
          allowedActions: {
            ...createHrEmploymentAllowedActions(EmploymentStatus.Enable, isPrimary),
            transfer: { allowed: false, reason: "USER_DISABLED" },
          },
        },
        {
          ...employment,
          id: 43,
          status: EmploymentStatus.Pause,
          position: { ...employment.position, posName: "暂停岗位" },
        },
        {
          ...employment,
          id: 44,
          status: EmploymentStatus.Disable,
          managementPath: null,
          allowedActions: createHrEmploymentAllowedActions(EmploymentStatus.Disable, false),
          position: { ...employment.position, posName: "结束岗位" },
        },
      ],
    }),
    "admin.employment.clearPrimary": () => {
      isPrimary = false;
      return done;
    },
    "admin.employment.pause": () => {
      paused = true;
      return done;
    },
  });
  const drawer = await openUser();
  const row = () => within(drawer.getByRole("row", { name: /财务经理/ }));
  const link = await row().findByRole("link", { name: "财务部" });
  expect(link).toHaveAttribute(
    "href",
    "/organization-responsibilities/assignments?employment=42&lifecycle=open&assignment=101",
  );
  expect(calls("admin.organizationResponsibility.searchAssignments")).toContainEqual({
    employmentId: 42,
    lifecycle: "open",
    limit: 20,
  });
  const history = drawer.getByRole("checkbox", { name: "显示已结束任职" });
  expect(drawer.getByRole("row", { name: /暂停岗位/ })).toBeVisible();
  expect(drawer.queryByRole("row", { name: /结束岗位/ })).not.toBeInTheDocument();
  fireEvent.click(history);
  const ended = within(drawer.getByRole("row", { name: /结束岗位/ }));
  expect(ended.queryByRole("link")).not.toBeInTheDocument();
  expect(ended.queryByRole("button", { name: /暂\s*停|结\s*束|主岗/ })).not.toBeInTheDocument();
  fireEvent.click(history);
  expect(drawer.queryByRole("row", { name: /结束岗位/ })).not.toBeInTheDocument();
  expect(calls("admin.user.detail")).toHaveLength(1);
  expect(row().getByRole("button", { name: /转\s*岗/ })).toBeDisabled();
  expect(row().getByRole("button", { name: /转\s*岗/ })).toHaveAttribute("title", "用户已停用，不能新增任职或转岗");
  expect(row().getByRole("button", { name: /结\s*束/ })).toBeEnabled();
  fireEvent.click(row().getByRole("button", { name: "取消主岗" }));
  await confirmModal("取消 张三 的主任职？", "取消主岗");
  expect(await row().findByRole("button", { name: "设主岗" })).toBeEnabled();

  fireEvent.click(drawer.getByRole("button", { name: /^编\s*辑$/ }));
  fillField(drawer.getByRole("textbox", { name: "姓名" }), "未保存");
  fireEvent.click(row().getByRole("button", { name: /暂\s*停/ }));
  await confirmModal("确认暂停该任职？", "暂停任职");
  await waitFor(() => expect(drawer.queryByRole("textbox", { name: "姓名" })).not.toBeInTheDocument());
  expect(drawer.getByRole("button", { name: /^编\s*辑$/ })).toBeDisabled();
  expect(collectMutationRequests().map(({ procedure, input }) => ({ procedure, input }))).toEqual([
    { procedure: "admin.employment.clearPrimary", input: { id: employment.id } },
    { procedure: "admin.employment.pause", input: { id: employment.id } },
  ]);
});

it("retries the initial user detail read from its drawer", async () => {
  let available = false;
  const { calls, user: operator } = renderUsers({
    "admin.user.detail": () => (available ? user : rpcFailure(503, undefined, "用户详情暂不可用")),
  });
  const row = within(await screen.findByRole("row", { name: /张三/ }));
  await operator.click(row.getByRole("button", { name: "查看" }));
  const drawer = within(await screen.findByRole("dialog"));
  const alert = await drawer.findByRole("alert");
  expect(alert).toHaveTextContent("用户详情加载失败");

  available = true;
  await operator.click(within(alert).getByRole("button", { name: /重\s*试/ }));
  expect(await drawer.findByRole("region", { name: "基本信息" })).toBeVisible();
  expect(drawer.queryByRole("alert")).not.toBeInTheDocument();
  expect(calls("admin.user.detail")).toEqual([{ username: user.username }, { username: user.username }]);
});
