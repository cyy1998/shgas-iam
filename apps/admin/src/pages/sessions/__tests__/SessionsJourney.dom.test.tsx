import type { SessionListItem } from "@admin/services/session-management";
import { expect, it, vi } from "vitest";
import { loginStateUnavailable } from "~admin/test/mocks/rpc";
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
  let lastPageRevoked = false;
  const app = open(
    {
      "admin.sessionManagement.listSessions": ({ conditions, pageNum = 1 }) => {
        if (conditions?.kind !== "clientSession") return list(firstPageSessions);
        if (unavailable) return loginStateUnavailable;
        const root = conditions.userSessionId === current.principalSessionId ? current : deleted;
        const rows =
          lastPageRevoked && pageNum === 2 ? [] : [childOf(root, `${root.principalSessionId}-app-${pageNum}`)];
        return list(rows, { total: lastPageRevoked ? 20 : 21, pageNum });
      },
      "admin.sessionManagement.revokeSessions": () => {
        lastPageRevoked = true;
        return {
          changed: true,
          result: {
            scope: "session",
            generation: "unified",
            currentPrincipalSessionExcluded: false,
            sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 1, excluded: 0, failed: 0, unknown: 0 },
            batch: { results: [], unfinished: [] },
          },
        };
      },
    },
    { inShell: true },
  );
  const currentRow = within(await screen.findByRole("row", { name: /张三/ }));
  const otherRow = within(screen.getByRole("row", { name: /已删除用户/ }));
  expect(app.inputs("listSessions")).toMatchObject([{ conditions: { kind: "userSession" } }]);
  fireEvent.click(currentRow.getByRole("button", { name: "应用会话" }));
  const client = await screen.findByText("ps-current-app-1");
  const expanded = client.closest<HTMLElement>(".ant-table-expanded-row");
  if (!expanded) throw new Error("Expected the ClientSession in an expanded row");
  fireEvent.click(within(expanded).getByRole("button", { name: "下一页" }));
  await screen.findByText("ps-current-app-2");
  expect(app.inputs("listSessions").at(-1)).toMatchObject({
    conditions: { kind: "clientSession", userSessionId: "ps-current" },
    pageNum: 2,
  });
  await app.click("下线应用会话");
  await app.click("确认下线");
  expect(await screen.findByText("ps-current-app-1")).toBeVisible();
  fireEvent.click(otherRow.getByRole("button", { name: "应用会话" }));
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

it.each([
  ["会话记录", "筛选会话用户", "listSessions"],
  ["临时登录限制", "筛选限制用户", "listLoginRestrictions"],
] as const)("ignores an outdated refresh failure in %s after filtering", async (tab, filterLabel, procedure) => {
  const late = Promise.withResolvers<void>();
  const delivered = Promise.withResolvers<void>();
  let delayNext = false;
  const pendingRead = async <T,>(rows: T[], userId?: number) => {
    if (delayNext) {
      delayNext = false;
      await late.promise;
      return loginStateUnavailable;
    }
    return list(userId === 42 ? rows.slice(0, 1) : rows);
  };
  const onResponse = ({ request }: { request: Request }) => {
    const url = decodeURIComponent(request.url);
    if (url.includes(procedure) && !url.includes('"userId"')) delivered.resolve();
  };
  const app = open({
    "admin.sessionManagement.listSessions": ({ conditions }) => pendingRead(firstPageSessions, conditions?.userId),
    "admin.sessionManagement.listLoginRestrictions": ({ conditions }) =>
      pendingRead(firstPageLoginRestrictions, conditions?.userId),
  });
  if (tab === "临时登录限制") await app.tab(tab);
  const panel = within(await screen.findByRole("tabpanel", { name: tab }));
  await panel.findByRole("row", { name: /已删除用户/ });
  server.events.on("response:mocked", onResponse);
  try {
    delayNext = true;
    await app.click("手动刷新");
    await waitFor(() => expect(app.inputs(procedure)).toHaveLength(2));
    fireEvent.change(panel.getByRole("combobox", { name: filterLabel }), { target: { value: "张" } });
    await app.user.click(await screen.findByText("张三（zhangsan）", { exact: true }));
    await waitFor(() => expect(panel.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument());
    await act(async () => {
      late.resolve();
      await delivered.promise;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });
    expect(panel.getByRole("row", { name: /张三/ })).toBeVisible();
    expect(panel.queryByText("登录状态服务暂时不可用")).not.toBeInTheDocument();
  } finally {
    late.resolve();
    server.events.removeListener("response:mocked", onResponse);
  }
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
    fireEvent.click(buttons[0]);
    await started.promise;
    allowed = false;
    if (change === "switch-root") {
      const second = (await screen.findAllByRole("button", { name: "应用会话" }))[0];
      fireEvent.click(second);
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
  let filteredEmpty = false;
  const app = open({
    "admin.sessionManagement.listSessions": ({ conditions, pageNum }) =>
      conditions?.userId === 42
        ? list(filteredEmpty ? [] : [current])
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
  filteredEmpty = true;
  await app.click("手动刷新");
  await screen.findByText("暂无数据", { selector: ".ant-empty-description" });
  await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(reads + 1));
  await app.click("清除");
  expect(await screen.findByRole("row", { name: /已删除用户/ })).toBeVisible();
  expect(app.inputs("listSessions").at(-1)).toMatchObject({ pageNum: 1, conditions: { kind: "userSession" } });
  expect(app.inputs("listSessions").at(-1)).not.toMatchObject({ conditions: { userId: 42 } });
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
    expect(dialog).toHaveTextContent("已删除用户 (deleted-user)");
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

it("blocks overlapping login restriction releases and returns to the preceding page", async () => {
  const gate = Promise.withResolvers<{ changed: true; result: { failureStateCleared: true } }>();
  let released = false;
  const extra = {
    ...firstPageLoginRestrictions[0],
    user: { ...current.user, id: 44, name: "王五", username: "wangwu" },
  };
  const app = open({
    "admin.sessionManagement.listLoginRestrictions": ({ pageNum }) =>
      list(pageNum === 2 ? (released ? [] : [firstPageLoginRestrictions[1], extra]) : [firstPageLoginRestrictions[0]], {
        total: released ? 20 : 22,
        pageNum,
      }),
    "admin.sessionManagement.releaseLoginRestriction": async () => {
      const response = await gate.promise;
      released = true;
      return response;
    },
  });
  await app.tab("临时登录限制");
  await screen.findByRole("row", { name: /张三/ });
  await app.click("下一页");
  const target = within(await screen.findByRole("row", { name: /已删除用户/ }));
  const other = within(screen.getByRole("row", { name: /王五/ }));
  await app.user.click(target.getByRole("button", { name: "解除限制" }));
  try {
    await app.click("确认解除");
    await waitFor(() => expect(app.inputs("releaseLoginRestriction")).toEqual([{ userId: 43 }]));
    expect(other.getByRole("button", { name: "解除限制" })).toBeDisabled();
  } finally {
    gate.resolve({ changed: true, result: { failureStateCleared: true } });
  }
  expect(await screen.findByRole("row", { name: /张三/ })).toBeVisible();
  expect(app.inputs("releaseLoginRestriction")).toHaveLength(1);
});

it("clears stale actions on either tab and distinguishes an empty inventory from unavailability", async () => {
  let offline = false;
  let empty = false;
  const app = open({
    "admin.sessionManagement.listSessions": () =>
      offline ? loginStateUnavailable : list(empty ? [] : firstPageSessions),
    "admin.sessionManagement.listLoginRestrictions": () =>
      offline ? loginStateUnavailable : list(firstPageLoginRestrictions),
  });
  for (const [tab, action, procedure] of [
    ["会话记录", "下线该用户全部", "listSessions"],
    ["临时登录限制", "解除限制", "listLoginRestrictions"],
  ] as const) {
    if (tab === "临时登录限制") await app.tab(tab);
    const panel = within(await screen.findByRole("tabpanel", { name: tab }));
    const row = within(await panel.findByRole("row", { name: /已删除用户/ }));
    expect(row.getByRole("button", { name: action })).toBeEnabled();
    offline = true;
    await app.click("手动刷新");
    expect(await panel.findByText("登录状态服务暂时不可用")).toBeVisible();
    expect(panel.queryByText("暂无数据")).not.toBeInTheDocument();
    expect(panel.queryByRole("row", { name: /已删除用户/ })).not.toBeInTheDocument();
    expect(panel.queryByRole("button", { name: action })).not.toBeInTheDocument();
    expect(app.inputs(procedure)).toHaveLength(2);
    offline = false;
  }
  empty = true;
  await app.tab("会话记录");
  await app.click("手动刷新");
  const sessions = within(await screen.findByRole("tabpanel", { name: "会话记录" }));
  expect(await sessions.findByText("暂无数据", { selector: ".ant-empty-description" })).toBeVisible();
  expect(sessions.queryByText("加载失败")).not.toBeInTheDocument();
  expect(app.inputs("revokeSessions")).toEqual([]);
});
