import type { SessionListItem, SessionRevokeInput, SessionRevokeResult } from "@admin/services/session-management";
import { expect, it, vi } from "vitest";
import { rpcFailure } from "~admin/test/mocks/rpc";
import { screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { childOf, current, deleted, list, open } from "./session-journey";

registerMswLifecycle();

it("retries the original unfinished ClientSession identity across action and list refreshes", {
  timeout: 15_000,
}, async () => {
  const row = childOf(current, "portal");
  const identity = row.record.identity;
  let allowed = false;
  let written = 0;
  const app = open({
    "admin.sessionManagement.listSessions": ({ conditions }) =>
      list<SessionListItem>(conditions?.kind === "clientSession" ? [row] : [current], { revoke: allowed }),
    "admin.sessionManagement.revokeSessions": () => {
      const retry = ++written > 1;
      return {
        changed: retry,
        result: {
          scope: "session",
          generation: "unified",
          currentPrincipalSessionExcluded: false,
          sessions: {
            userSessionsTerminated: 0,
            clientSessionsTerminated: retry ? 1 : 0,
            excluded: 0,
            failed: 0,
            unknown: retry ? 0 : 1,
          },
          batch: {
            results: [{ target: identity, status: retry ? "terminated" : "unknown" }],
            unfinished: retry ? [] : [identity],
          },
          artifactCleanup: { attempted: 0, succeeded: 0, failed: 0 },
        },
      };
    },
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
  const unfinished = "原批次仍有 1 项未确认完成";
  await screen.findByText(unfinished);
  const captured = { target: { type: "captured", targets: [identity] } };
  expect(app.inputs("revokeSessions")).toEqual([captured]);
  allowed = false;
  await app.click("手动刷新");
  const retry = () => screen.getByRole("button", { name: "重试未完成集合" });
  await waitFor(() => expect(retry()).toBeDisabled());
  await app.user.hover(action().parentElement ?? action());
  expect(await screen.findByText("存在未完成撤销批次，请先处理顶部原批次")).toBeVisible();
  await app.tab("临时登录限制");
  await app.tab("会话记录");
  expect(screen.getByText(unfinished)).toBeVisible();
  expect(app.inputs("revokeSessions")).toHaveLength(1);
  allowed = true;
  await app.click("手动刷新");
  await waitFor(() => expect(retry()).toBeEnabled());
  await app.click("重试未完成集合");
  await app.click(/^确\s*定$/);
  await waitFor(() => expect(screen.queryByText(unfinished)).not.toBeInTheDocument());
  expect(app.inputs("revokeSessions")).toEqual([captured, captured]);
});

it("confirms each revocation target and reports its unified effects", async () => {
  const outcomes = [
    {
      row: deleted,
      action: "强制下线本次",
      target: { type: "session", principalSessionId: "ps-deleted" },
      users: 1,
      clients: 1,
      excluded: 0,
      unknown: 0,
    },
    {
      row: deleted,
      action: "下线该用户全部",
      target: { type: "user", userId: 43 },
      users: 2,
      clients: 2,
      excluded: 0,
      unknown: 0,
    },
    {
      row: current,
      action: "下线该用户全部",
      target: { type: "user", userId: 42 },
      users: 1,
      clients: 2,
      excluded: 1,
      unknown: 0,
    },
    {
      row: current,
      action: "下线该用户全部",
      target: { type: "user", userId: 42 },
      users: 0,
      clients: 2,
      excluded: 1,
      unknown: 1,
    },
  ] as const;
  const revoke = vi.fn<() => SessionRevokeResult>();
  const app = open({ "admin.sessionManagement.revokeSessions": revoke });
  const currentRow = within(await screen.findByRole("row", { name: /张三/ }));
  expect(currentRow.getByRole("button", { name: "强制下线本次" })).toBeDisabled();
  const targets: SessionRevokeInput[] = [];
  for (const { row, action, target, users, clients, excluded, unknown } of outcomes) {
    const cleanup = {
      attempted: 2,
      succeeded: 1,
      failed: 1,
      reference: "private-cleanup-id",
      error: "private-cleanup-error",
    };
    const result: SessionRevokeResult = {
      changed: true,
      result: {
        scope: target.type === "user" ? "user" : "session",
        generation: "unified",
        currentPrincipalSessionExcluded: Boolean(excluded),
        sessions: { userSessionsTerminated: users, clientSessionsTerminated: clients, excluded, failed: 0, unknown },
        ...(unknown ? {} : { artifactCleanup: cleanup }),
      },
    };
    revoke.mockReturnValueOnce(result);
    const rowView = within(screen.getByRole("row", { name: new RegExp(row.user.name ?? "") }));
    await app.user.click(rowView.getByRole("button", { name: action }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(`${row.user.name} (${row.user.username})`);
    expect(dialog).toHaveTextContent("不能保证第三方自行建立的本地会话退出");
    expect(dialog).toHaveTextContent("不会阻止未来重新登录");
    if (target.type === "user") {
      expect(dialog).toHaveTextContent("已索引");
      if (excluded) {
        expect(dialog).toHaveTextContent("保留当前管理端根会话");
        expect(dialog).toHaveTextContent("本人的其他根会话");
      } else {
        expect(dialog).toHaveTextContent("操作期间或之后建立的新会话仍可能存在");
      }
    } else {
      expect(dialog).toHaveTextContent("确认强制下线本次会话？");
    }
    expect(within(dialog).queryByRole("textbox")).not.toBeInTheDocument();
    expect(app.inputs("revokeSessions")).toEqual(targets);
    const reads = app.inputs("listSessions").length;
    await app.user.click(within(dialog).getByRole("button", { name: "确认下线" }));
    const counts = `已终止 ${users} 个根会话、${clients} 个应用会话；保留 ${excluded} 个当前根`;
    const detail = unknown
      ? "失败 0 项，结果未知 1 项，请刷新后明确发起新操作"
      : "产物回收尝试 2 项、成功 1 项、失败 1 项";
    expect(await screen.findByText(`${counts}；${detail}`)).toBeVisible();
    await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(reads + 1));
    targets.push({ target });
    expect(app.inputs("revokeSessions")).toEqual(targets);
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(screen.queryByText(/private-cleanup-/)).not.toBeInTheDocument();
  }
});

it("rereads sessions after losing a revoke response and keeps the unfinished batch locked", async () => {
  const target = childOf(current, "portal").record.identity;
  let writes = 0;
  const app = open({
    "admin.sessionManagement.revokeSessions": () => {
      if (++writes > 1) return rpcFailure(500);
      return {
        changed: false,
        result: {
          scope: "user",
          generation: "unified",
          currentPrincipalSessionExcluded: false,
          sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, excluded: 0, failed: 0, unknown: 1 },
          batch: { results: [{ target, status: "unknown" }], unfinished: [target] },
        },
      };
    },
  });
  const other = within(await screen.findByRole("row", { name: /已删除用户/ }));
  await app.user.click(other.getByRole("button", { name: "下线该用户全部" }));
  await app.click("确认下线");
  await screen.findByText("原批次仍有 1 项未确认完成");
  await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(2));
  await app.click("重试未完成集合");
  await app.click(/^确\s*定$/);
  expect(await screen.findByText("会话下线结果未确认，请核对最新会话状态后再决定是否重新操作")).toBeVisible();
  await waitFor(() => expect(app.inputs("listSessions")).toHaveLength(3));
  expect(screen.getByText("原批次仍有 1 项未确认完成")).toBeVisible();
  expect(other.getByRole("button", { name: "下线该用户全部" })).toBeDisabled();
  expect(app.inputs("revokeSessions")).toHaveLength(2);
});

it("protects the current root and locks other revoke actions while a confirmed request is pending", async () => {
  const gate = Promise.withResolvers<SessionRevokeResult>();
  const app = open({ "admin.sessionManagement.revokeSessions": () => gate.promise });
  const own = within(await screen.findByRole("row", { name: /张三/ }));
  const other = within(screen.getByRole("row", { name: /已删除用户/ }));
  const protectedButton = own.getByRole("button", { name: "强制下线本次" });
  expect(protectedButton).toBeDisabled();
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
        generation: "unified",
        currentPrincipalSessionExcluded: false,
        sessions: { userSessionsTerminated: 0, clientSessionsTerminated: 0, excluded: 0, failed: 0, unknown: 0 },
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
          generation: "unified",
          currentPrincipalSessionExcluded: false,
          sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 0, excluded: 0, failed: 0, unknown: 0 },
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
