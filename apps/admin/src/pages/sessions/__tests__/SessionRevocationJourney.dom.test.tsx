import type { SessionListItem, SessionRevokeResult, SessionRevokeTarget } from "@admin/services/session-management";
import { expect, it, vi } from "vitest";
import { rpcFailure } from "~admin/test/mocks/rpc";
import { screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { childOf, current, deleted, list, open } from "./session-journey";

registerMswLifecycle();

it("checks the latest permissions and revokes only the selected client session", async () => {
  const row = childOf(current, "portal");
  let allowed = false;
  const app = open({
    "admin.sessionManagement.listSessions": ({ conditions }) =>
      list<SessionListItem>(conditions?.kind === "clientSession" ? [row] : [current], { revoke: allowed }),
    "admin.sessionManagement.revokeSessions": () => ({
      changed: true,
      result: {
        scope: "session",
        currentPrincipalSessionExcluded: false,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 1, excluded: 0 },
      },
    }),
  });
  const action = () => screen.getByRole("button", { name: "下线应用会话" });
  await app.click("应用会话");
  await screen.findByText("portal", { exact: true });
  expect(action()).toBeDisabled();
  allowed = true;
  await app.click("刷新应用会话");
  await waitFor(() => expect(action()).toBeEnabled());
  allowed = false;
  await app.click("手动刷新");
  await waitFor(() => expect(action()).toBeDisabled());
  allowed = true;
  await app.click("手动刷新");
  await waitFor(() => expect(action()).toBeEnabled());
  await app.click("下线应用会话");
  expect(await screen.findByRole("dialog")).toHaveTextContent("张三 (zhangsan)");
  expect(screen.getByRole("dialog")).toHaveTextContent("portal");
  await app.click("确认下线");
  expect(await screen.findByText("已终止 0 个用户会话、1 个应用会话。")).toBeVisible();
  expect(app.inputs("revokeSessions")).toEqual([
    { target: { type: "clientSession", clientSessionId: row.record.clientSessionId } },
  ]);
});

it("confirms each revocation target and reports its effect", async () => {
  const outcomes = [
    {
      row: deleted,
      action: "强制下线本次",
      target: { type: "session", principalSessionId: "ps-deleted" },
      users: 1,
      clients: 1,
      excluded: 0,
    },
    {
      row: deleted,
      action: "下线该用户全部",
      target: { type: "user", userId: 43 },
      users: 2,
      clients: 2,
      excluded: 0,
    },
    {
      row: current,
      action: "下线该用户全部",
      target: { type: "user", userId: 42 },
      users: 1,
      clients: 2,
      excluded: 1,
    },
  ] as const;
  const revoke = vi.fn<() => SessionRevokeResult>();
  const app = open({ "admin.sessionManagement.revokeSessions": revoke });
  const currentRow = within(await screen.findByRole("row", { name: /张三/ }));
  expect(currentRow.getByRole("button", { name: "强制下线本次" })).toBeDisabled();
  const targets: { target: SessionRevokeTarget }[] = [];
  for (const { row, action, target, users, clients, excluded } of outcomes) {
    const result: SessionRevokeResult = {
      changed: true,
      result: {
        scope: target.type === "user" ? "user" : "session",
        currentPrincipalSessionExcluded: Boolean(excluded),
        sessions: { userSessionsTerminated: users, clientSessionsTerminated: clients, excluded },
      },
    };
    revoke.mockReturnValueOnce(result);
    const rowView = within(screen.getByRole("row", { name: new RegExp(row.user.name ?? "") }));
    await app.user.click(rowView.getByRole("button", { name: action }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(`${row.user.name} (${row.user.username})`);
    expect(dialog).toHaveTextContent("第三方应用的本地会话可能仍然有效");
    expect(dialog).toHaveTextContent("用户可以重新登录");
    if (target.type === "user") {
      expect(dialog).toHaveTextContent(excluded ? "保留当前管理会话" : "全部用户会话和应用会话");
    } else {
      expect(dialog).toHaveTextContent("确认强制下线本次会话？");
    }
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    expect(app.inputs("revokeSessions")).toEqual(targets);
    const reads = app.inputs("listSessions").length;
    await app.user.click(within(dialog).getByRole("button", { name: "确认下线" }));
    const counts = `已终止 ${users} 个用户会话、${clients} 个应用会话。`;
    expect(await screen.findByText(excluded ? `${counts}已保留当前管理会话。` : counts)).toBeVisible();
    await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(reads + 1));
    targets.push({ target });
    expect(app.inputs("revokeSessions")).toEqual(targets);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  }
});

it("refreshes the list without replaying a request when the response is lost", async () => {
  const app = open({ "admin.sessionManagement.revokeSessions": () => rpcFailure(500) });
  const other = within(await screen.findByRole("row", { name: /已删除用户/ }));
  await app.user.click(other.getByRole("button", { name: "下线该用户全部" }));
  await app.click("确认下线");
  expect(await screen.findByText("会话下线结果未确认，请核对最新会话状态后再决定是否重新操作")).toBeVisible();
  await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(2));
  expect(app.inputs("revokeSessions")).toEqual([{ target: { type: "user", userId: 43 } }]);
});

it("protects the current root and locks other revoke actions while a confirmed request is pending", async () => {
  const gate = Promise.withResolvers<SessionRevokeResult>();
  const app = open({ "admin.sessionManagement.revokeSessions": () => gate.promise });
  const own = within(await screen.findByRole("row", { name: /张三/ }));
  const other = within(screen.getByRole("row", { name: /已删除用户/ }));
  const protectedButton = own.getByRole("button", { name: "强制下线本次" });
  expect(protectedButton).toBeDisabled();
  expect(protectedButton).toHaveAccessibleDescription("当前管理会话受保护");
  await app.user.hover(protectedButton.parentElement ?? protectedButton);
  expect(await screen.findByText("当前管理会话受保护")).toBeVisible();
  await app.user.click(protectedButton);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await app.user.click(other.getByRole("button", { name: "强制下线本次" }));
  try {
    await app.click("确认下线");
    await waitFor(() => expect(app.inputs("revokeSessions")).toHaveLength(1));
    expect(own.getByRole("button", { name: "下线该用户全部" })).toBeDisabled();
    expect(other.getByRole("button", { name: "下线该用户全部" })).toBeDisabled();
  } finally {
    gate.resolve({
      changed: false,
      result: {
        scope: "session",
        currentPrincipalSessionExcluded: false,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, excluded: 0 },
      },
    });
  }
  await waitFor(() => expect(other.getByRole("button", { name: "下线该用户全部" })).toBeEnabled());
  expect(app.inputs("revokeSessions")).toEqual([{ target: { type: "session", principalSessionId: "ps-deleted" } }]);
});

it("returns to the preceding root session page after revoking its last record", async () => {
  let revoked = false;
  const app = open({
    "admin.sessionManagement.listSessions": ({ pageNum }) =>
      list<SessionListItem>(pageNum === 2 ? (revoked ? [] : [deleted]) : [current], {
        total: revoked ? 20 : 21,
        pageNum,
      }),
    "admin.sessionManagement.revokeSessions": () => {
      revoked = true;
      return {
        changed: true,
        result: {
          scope: "session",
          currentPrincipalSessionExcluded: false,
          sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 0, excluded: 0 },
        },
      };
    },
  });
  await screen.findByRole("row", { name: /张三/ });
  await app.click("下一页");
  await screen.findByRole("row", { name: /已删除用户/ });
  await app.click("强制下线本次");
  await app.click("确认下线");
  expect(await screen.findByRole("row", { name: /张三/ })).toBeVisible();
  expect(app.inputs("listSessions").at(-1)).toMatchObject({ pageNum: 1 });
});
