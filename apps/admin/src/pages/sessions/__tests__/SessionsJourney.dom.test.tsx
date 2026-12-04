import type { SessionListItem } from "@admin/services/session-management";
import { expect, it, vi } from "vitest";
import { auditFailedAfterEffect, loginStateUnavailable } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import {
  childOf,
  current,
  deleted,
  firstPageLoginRestrictions,
  firstPageSessions,
  list,
  open,
  secondPageSession,
} from "./session-journey";

registerMswLifecycle();
registerAdminAppLifecycle();

it("loads application sessions per root on demand, paginates, and clears actions after a failed refresh", async () => {
  let unavailable = false;
  const app = open(
    {
      "admin.sessionManagement.listSessions": ({ conditions, pageNum = 1 }) => {
        if (conditions?.kind !== "clientSession") return list(firstPageSessions);
        if (unavailable) return loginStateUnavailable;
        const root = conditions.userSessionId === current.principalSessionId ? current : deleted;
        return list([childOf(root, `${root.principalSessionId}-app-${pageNum}`)], { total: 21, pageNum });
      },
    },
    { inShell: true },
  );
  const currentRow = within(await screen.findByRole("row", { name: /张三/ }));
  const otherRow = within(screen.getByRole("row", { name: /已删除用户/ }));
  expect(app.inputs("listSessions")).toMatchObject([{ conditions: { kind: "userSession" } }]);
  await act(async () => app.user.click(currentRow.getByRole("button", { name: "应用会话" })));
  const client = await screen.findByText("ps-current-app-1");
  const expanded = client.closest<HTMLElement>(".ant-table-expanded-row");
  if (!expanded) throw new Error("Expected the ClientSession in an expanded row");
  await app.user.click(within(expanded).getByRole("button", { name: "下一页" }));
  await screen.findByText("ps-current-app-2");
  expect(app.inputs("listSessions").at(-1)).toMatchObject({
    conditions: { kind: "clientSession", userSessionId: "ps-current" },
    pageNum: 2,
  });
  await app.user.click(otherRow.getByRole("button", { name: "应用会话" }));
  await screen.findByText("ps-deleted-app-1");
  expect(app.inputs("listSessions").at(-1)).toMatchObject({
    conditions: { kind: "clientSession", userSessionId: "ps-deleted" },
    pageNum: 1,
  });
  unavailable = true;
  await app.click("刷新应用会话");
  expect(await screen.findByText("登录状态服务暂时不可用")).toBeVisible();
  expect(screen.queryByRole("button", { name: "下线应用会话" })).not.toBeInTheDocument();
});

it.each(["switch-root", "refresh-root"])("ignores a late application response after %s", async (change) => {
  const late = Promise.withResolvers<void>();
  const started = Promise.withResolvers<void>();
  let allowed = true;
  let delayedStarted = false;
  const app = open({
    "admin.sessionManagement.listSessions": async ({ conditions }) => {
      if (conditions?.kind !== "clientSession") return list(firstPageSessions, { revoke: allowed });
      if (conditions.userSessionId === "ps-current" && !delayedStarted) {
        delayedStarted = true;
        started.resolve();
        await late.promise;
        return list([childOf(current, "late-app")], { revoke: true });
      }
      return list([], { revoke: false });
    },
  });
  const delivered = Promise.withResolvers<void>();
  const onResponse = ({ request }: { request: Request }) => {
    if (decodeURIComponent(request.url).includes("ps-current")) delivered.resolve();
  };
  server.events.on("response:mocked", onResponse);
  try {
    const buttons = await screen.findAllByRole("button", { name: "应用会话" });
    await app.user.click(buttons[0]);
    await started.promise;
    allowed = false;
    if (change === "switch-root") {
      const second = (await screen.findAllByRole("button", { name: "应用会话" }))[0];
      await app.user.click(second);
      await screen.findByText("暂无应用会话");
    } else {
      await app.click("手动刷新");
    }
    const revoke = () =>
      within(screen.getByRole("row", { name: /已删除用户/ })).getByRole("button", { name: "下线该用户全部" });
    await waitFor(() => expect(revoke()).toBeDisabled());
    await act(async () => {
      late.resolve();
      await delivered.promise;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(revoke()).toBeDisabled();
    if (change === "switch-root") expect(screen.queryByText("late-app")).not.toBeInTheDocument();
  } finally {
    late.resolve();
    server.events.removeListener("response:mocked", onResponse);
  }
});

it("paginates session records, applies an exact user filter, and refreshes explicitly", async () => {
  const app = open({
    "admin.sessionManagement.listSessions": ({ conditions, pageNum }) =>
      conditions?.userId === 42
        ? list([current])
        : list<SessionListItem>(pageNum === 2 ? [secondPageSession] : firstPageSessions, { pageNum, total: 21 }),
  });
  expect(await screen.findByText("密码、手机验证码")).toBeVisible();
  expect(screen.getByText("203.0.113.42")).toBeVisible();
  expect(screen.getByText("手机 / iOS / 微信")).toBeVisible();
  expect(screen.getByText("当前会话")).toBeVisible();
  await app.click("下一页");
  expect((await screen.findAllByText("未知", { exact: true }))[0]).toBeVisible();
  await waitFor(() => expect(app.inputs("listSessions").at(-1)).toMatchObject({ pageNum: 2 }));
  await waitFor(() => expect(screen.queryByText("张三", { exact: true })).not.toBeInTheDocument());
  fireEvent.change(screen.getByRole("combobox", { name: "筛选会话用户" }), { target: { value: "张" } });
  await app.user.click(await screen.findByText("张三（zhangsan）", { exact: true }));
  await screen.findByRole("row", { name: /张三/ });
  expect(app.inputs("listSessions").at(-1)).toMatchObject({ pageNum: 1, conditions: { userId: 42 } });
  const reads = app.inputs("listSessions").length;
  await app.click("手动刷新");
  await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(reads + 1));
});

it("filters restrictions by exact user and decrements the countdown locally without polling", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const app = open({
    "admin.sessionManagement.listLoginRestrictions": ({ conditions }) =>
      list(conditions?.userId === 42 ? [firstPageLoginRestrictions[0]] : firstPageLoginRestrictions),
  });
  await app.tab("临时登录限制");
  const row = within(await screen.findByRole("row", { name: /张三/ }));
  const countdown = row.getByText(/^剩余 \d+ 分 \d+ 秒$/);
  expect(row.getByText("登录失败次数过多")).toBeVisible();
  expect(row.getByText("密码", { exact: true })).toBeVisible();
  const initial = countdown.textContent;
  const reads = app.inputs("listLoginRestrictions").length;
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5000);
  try {
    act(() => vi.advanceTimersByTime(1000));
    expect(countdown.textContent).not.toBe(initial);
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
  expect(app.inputs("listLoginRestrictions")).toHaveLength(reads);
  fireEvent.change(screen.getByRole("combobox", { name: "筛选限制用户" }), { target: { value: "张" } });
  await app.user.click(await screen.findByText("张三（zhangsan）", { exact: true }));
  await waitFor(() => expect(screen.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument());
  expect(app.inputs("listLoginRestrictions").at(-1)).toMatchObject({ conditions: { userId: 42 } });
});

it.each([false, true])(
  "refreshes an audit-after-effect failure without replay (restriction %s)",
  async (restriction) => {
    let changed = false;
    const commit = () => {
      changed = true;
      return auditFailedAfterEffect;
    };
    const app = open({
      "admin.sessionManagement.listSessions": () => list(changed ? [current] : firstPageSessions),
      "admin.sessionManagement.listLoginRestrictions": () =>
        list(changed ? [firstPageLoginRestrictions[0]] : firstPageLoginRestrictions),
      "admin.sessionManagement.revokeSessions": commit,
      "admin.sessionManagement.releaseLoginRestriction": commit,
    });
    const tabName = restriction ? "临时登录限制" : "会话记录";
    const listName = restriction ? "listLoginRestrictions" : "listSessions";
    const mutation = restriction ? "releaseLoginRestriction" : "revokeSessions";
    if (restriction) await app.tab(tabName);
    const row = within(await screen.findByRole("row", { name: /已删除用户/ }));
    await app.user.click(row.getByRole("button", { name: restriction ? "解除限制" : "下线该用户全部" }));
    const reads = app.inputs(listName).length;
    await app.click(restriction ? "确认解除" : "确认下线");
    const warning = "操作可能已生效，但审计记录失败，请刷新确认且不要自动重试";
    await screen.findByText(warning);
    await waitFor(() => expect(screen.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument());
    expect(app.inputs(listName)).toHaveLength(reads + 1);
    await app.click("手动刷新");
    await waitFor(() => expect(app.inputs(listName)).toHaveLength(reads + 2));
    expect(screen.getByText(warning)).toBeVisible();
    await app.tab(restriction ? "会话记录" : "临时登录限制");
    await app.tab(tabName);
    expect(screen.getByText(warning)).toBeVisible();
    expect(screen.getByText(/列表刷新成功不代表审计记录已补齐/)).toBeVisible();
    expect(app.inputs(mutation)).toEqual([restriction ? { userId: 43 } : { target: { type: "user", userId: 43 } }]);
  },
);

it.each(["changed", "expired", "unavailable"] as const)(
  "confirms a login lock release and handles a %s result",
  async (outcome) => {
    let released = false;
    const app = open({
      "admin.sessionManagement.listLoginRestrictions": () => list(released ? [] : [firstPageLoginRestrictions[1]]),
      "admin.sessionManagement.releaseLoginRestriction": () => {
        if (outcome === "unavailable") return loginStateUnavailable;
        released = outcome === "changed";
        return { changed: released, result: { failureStateCleared: true } };
      },
    });
    await app.tab("临时登录限制");
    await app.click("解除限制");
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("同时清除临时登录限制和当前失败历史");
    expect(dialog).toHaveTextContent("新失败会立即重新计数");
    expect(dialog).toHaveTextContent("不会撤销、创建、续期或恢复任何已有 Principal Session");
    expect(app.inputs("releaseLoginRestriction")).toEqual([]);
    await app.click("确认解除");
    const feedback = {
      changed: "临时登录限制已解除，当前失败历史已清理",
      expired: "限制已自然过期或已被处理",
      unavailable: "登录状态服务暂时不可用",
    };
    expect(await screen.findByText(feedback[outcome])).toBeVisible();
    if (outcome === "changed") {
      await waitFor(() => expect(screen.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument());
    } else {
      expect(screen.getByRole("row", { name: /已删除用户/ })).toBeVisible();
    }
    await waitFor(() => expect(app.inputs("listLoginRestrictions")).toHaveLength(outcome === "unavailable" ? 1 : 2));
    expect(app.inputs("releaseLoginRestriction")).toEqual([{ userId: 43 }]);
  },
);

it.each([false, true])("distinguishes an empty inventory from unavailable login state (%s)", async (unavailable) => {
  const app = open({
    "admin.sessionManagement.listSessions": () => (unavailable ? loginStateUnavailable : list([])),
  });
  if (unavailable) {
    expect(await screen.findByText("登录状态服务暂时不可用")).toBeVisible();
    expect(screen.queryByText("暂无数据")).not.toBeInTheDocument();
  } else {
    expect(
      await within(await screen.findByRole("tabpanel", { name: "会话记录" })).findByText("暂无数据", {
        selector: ".ant-empty-description",
      }),
    ).toBeVisible();
    expect(screen.queryByText("加载失败")).not.toBeInTheDocument();
  }
  expect(app.inputs("revokeSessions")).toEqual([]);
});

it.each(["会话记录", "临时登录限制"] as const)(
  "clears stale rows and actions when %s cannot be refreshed",
  async (tab) => {
    let offline = false;
    const app = open({
      "admin.sessionManagement.listSessions": () => (offline ? loginStateUnavailable : list(firstPageSessions)),
      "admin.sessionManagement.listLoginRestrictions": () =>
        offline ? loginStateUnavailable : list(firstPageLoginRestrictions),
    });
    const restrictions = tab === "临时登录限制";
    if (restrictions) await app.tab(tab);
    const row = within(await screen.findByRole("row", { name: /已删除用户/ }));
    const action = restrictions ? "解除限制" : "下线该用户全部";
    expect(row.getByRole("button", { name: action })).toBeEnabled();
    offline = true;
    await app.click("手动刷新");
    expect(await screen.findByText("登录状态服务暂时不可用")).toBeVisible();
    expect(screen.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: action })).not.toBeInTheDocument();
    expect(app.inputs(restrictions ? "listLoginRestrictions" : "listSessions")).toHaveLength(2);
  },
);
