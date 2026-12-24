import DelegationsPage from "@admin/pages/delegations";
import type { DelegationVo } from "@admin/services/delegation";
import { afterEach, expect, it, vi } from "vitest";
import { fillField, selectAntdOption, submitModal } from "~admin/test/mocks/factories";
import { mockAdminRpc, type RpcResolvers, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";

registerMswLifecycle();
afterEach(() => vi.restoreAllMocks());

const allowed = { allowed: true, reason: null } as const;
const denied = { allowed: false, reason: "RESOURCE_STATE_NOT_ACTIONABLE" } as const;
const row: DelegationVo = {
  id: 7,
  delegatorUserId: 1,
  delegateeUserId: 2,
  clientId: 3,
  organizationScopeId: 4,
  delegatorUsername: "alice",
  delegatorName: "Alice",
  delegateeUsername: "bob",
  delegateeName: "Bob",
  delegatorUser: { id: 1, username: "alice", name: "Alice", isDelete: false },
  delegateeUser: { id: 2, username: "bob", name: "Bob", isDelete: false },
  client: { id: 3, clientCode: "expense", clientName: "报销应用", isDelete: false },
  organizationScope: { id: 4, orgCode: "ROOT", orgName: "总部", isDelete: false },
  startTime: "2026-01-01T00:00:00Z",
  endTime: "2030-01-01T00:00:00Z",
  status: 1,
  description: "出差代办",
  createTime: "2026-01-01T00:00:00Z",
  updateTime: "2026-01-01T00:00:00Z",
  allowedActions: { edit: allowed, pause: allowed, resume: denied, end: allowed },
};
const paused = { ...row, status: 2, allowedActions: { edit: allowed, pause: denied, resume: allowed, end: allowed } };
const done = { changed: true, result: null };

function renderDelegations(overrides: RpcResolvers) {
  const rpc = mockAdminRpc({
    "admin.delegation.search": () => [row],
    "admin.delegation.selectUsers": () => [row.delegatorUser, row.delegateeUser],
    "admin.delegation.selectClients": ({ purpose }) => [
      row.client,
      ...(purpose === "filter" ? [{ id: 8, clientCode: "retired", clientName: "历史应用" }] : []),
    ],
    "admin.delegation.selectOrganizations": () => [row.organizationScope],
    ...overrides,
  });
  server.use(rpc.handler);
  const view = render(<DelegationsPage />);
  return {
    ...view,
    inputs: (action: string) =>
      rpc.requests.filter(({ procedure }) => procedure === `admin.delegation.${action}`).map(({ input }) => input),
  };
}

async function mountDelegations(overrides: RpcResolvers) {
  const view = renderDelegations(overrides);
  await screen.findByText(row.description ?? "");
  return view;
}

it("updates the label when the browser rounds the clock at expiry", async () => {
  vi.useFakeTimers({ now: new Date(row.endTime) });
  const clock = vi.spyOn(Date, "now").mockImplementation(() => Math.floor(new Date().getTime() / 10) * 10);
  try {
    const { inputs } = renderDelegations({});
    await act(() => vi.advanceTimersByTimeAsync(1));
    expect(screen.getByText("生效中")).toBeVisible();
    await act(() => vi.advanceTimersByTimeAsync(10));
    expect(screen.getByText("已到期")).toBeVisible();
    expect(inputs("search")).toHaveLength(1);
  } finally {
    clock.mockRestore();
    vi.useRealTimers();
  }
});

it("updates the active filter and label at both inclusive boundaries without reloading", async () => {
  vi.useFakeTimers({ now: new Date("2025-12-31T23:59:59.000Z") });
  const advance = (ms: number) =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
    });
  try {
    const { inputs } = renderDelegations({
      "admin.delegation.search": () => [{ ...row, endTime: "2026-01-01T00:00:01.000Z" }],
    });
    await advance(0);
    expect(screen.getByText("未开始")).toBeVisible();
    fireEvent.mouseDown(screen.getByRole("combobox", { name: "委托状态" }));
    fireEvent.click(screen.getByText("生效中", { selector: ".ant-select-item-option-content" }));
    await advance(0);
    expect(screen.queryByText("出差代办")).not.toBeInTheDocument();
    await advance(1000);
    expect(screen.getByRole("table")).toHaveTextContent("生效中");
    await advance(1000);
    expect(screen.getByText("出差代办")).toBeVisible();
    await advance(1);
    expect(screen.queryByText("出差代办")).not.toBeInTheDocument();
    await advance(0);
    expect(inputs("search")).toEqual([{}, { statuses: [1] }]);
  } finally {
    vi.useRealTimers();
  }
});

it("retains combined filters, offers historical apps only for filtering and creates from selected identities", async () => {
  const { user, inputs } = await mountDelegations({
    "admin.delegation.create": () => ({ changed: true, result: row }),
  });
  const query = () => inputs("search").at(-1);
  await selectAntdOption(screen.getByRole("combobox", { name: "应用筛选" }), "报销应用（expense）");
  await waitFor(() => expect(query()).toEqual({ clientIds: [3] }));
  fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
  await selectAntdOption(screen.getByRole("combobox", { name: "组织筛选" }), "总部（ROOT）");
  const start = screen.getByRole("textbox", { name: "期间起点" });
  await user.click(start);
  fillField(start, "2026-11-01 09:35");
  await user.keyboard("{Enter}");
  const filters = { clientIds: [3], orgCodes: ["ROOT"], startTime: new Date("2026-11-01T09:35").toISOString() };
  await waitFor(() => expect(query()).toEqual(filters));
  fireEvent.click(screen.getByRole("button", { name: /更多筛选/ }));
  fireEvent.click(screen.getByRole("button", { name: "刷新" }));
  await waitFor(() => expect(query()).toEqual(filters));
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() => expect(query()).toEqual({}));
  fireEvent.click(screen.getByRole("button", { name: "更多筛选" }));
  expect(screen.getByRole("textbox", { name: "期间起点" })).toHaveValue("");
  await selectAntdOption(screen.getByRole("combobox", { name: "应用筛选" }), "历史应用（retired）");
  await waitFor(() => expect(query()).toEqual({ clientIds: [8] }));
  fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
  await waitFor(() => expect(query()).toEqual({}));

  fireEvent.click(screen.getByRole("button", { name: "新建委托" }));
  const dialog = within(await screen.findByRole("dialog"));
  const app = dialog.getByRole("combobox", { name: "应用" });
  fireEvent.mouseDown(app);
  const visibleOption = ".ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option-content";
  const expense = await screen.findByText("报销应用（expense）", { selector: visibleOption });
  expect(screen.queryByText("历史应用（retired）", { selector: visibleOption })).not.toBeInTheDocument();
  fireEvent.click(expense);
  for (const [label, option] of [
    ["委托人", "Alice（alice）"],
    ["受托人", "Bob（bob）"],
    ["组织范围", "总部（ROOT）"],
  ]) {
    await selectAntdOption(dialog.getByRole("combobox", { name: label }), option);
  }
  for (const [label, value] of [
    ["开始时间", "2026-11-01 09:00"],
    ["结束时间", "2026-11-02 09:00"],
  ]) {
    const input = dialog.getByLabelText(label);
    await user.click(input);
    fillField(input, value);
    await user.keyboard("{Enter}");
  }
  fillField(dialog.getByLabelText("说明"), "明日代办");
  const reads = inputs("search").length;
  fireEvent.click(dialog.getByRole("button", { name: /确\s*定/ }));
  await waitFor(() => expect(inputs("search").length).toBeGreaterThan(reads));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(inputs("create")).toEqual([
    {
      delegatorUsername: "alice",
      delegateeUsername: "bob",
      clientId: 3,
      orgCode: "ROOT",
      description: "明日代办",
      startTime: new Date("2026-11-01T09:00").toISOString(),
      endTime: new Date("2026-11-02T09:00").toISOString(),
    },
  ]);
});

it("retains a conflicting draft and preserves exact period values when retrying an edit", async () => {
  let current = { ...row, startTime: "2026-01-01T00:00:19.125Z", endTime: "2030-01-01T00:00:21.345Z" };
  let attempts = 0;
  const { inputs } = await mountDelegations({
    "admin.delegation.search": () => [current],
    "admin.delegation.update": ({ data }) => {
      if (++attempts === 1) return rpcFailure(409, undefined, "委托期间冲突");
      current = { ...current, description: data.description ?? null };
      return done;
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "编辑" }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.queryByRole("combobox")).not.toBeInTheDocument();
  const note = dialog.getByLabelText("说明");
  fillField(note, "仅改说明");
  await submitModal(dialog);
  expect(await screen.findByText("委托期间冲突")).toBeVisible();
  expect(note).toHaveValue("仅改说明");
  expect(inputs("update")).toHaveLength(1);
  await submitModal(dialog);
  expect(await screen.findByRole("cell", { name: "仅改说明" })).toBeVisible();
  expect(inputs("update")).toEqual(
    Array.from({ length: 2 }, () => ({
      id: row.id,
      data: { startTime: current.startTime, endTime: current.endTime, description: "仅改说明" },
    })),
  );
});

it.each([false, true])("rereads pause facts without replay (unknown response=%s)", async (unknown) => {
  let current = row;
  const { inputs } = await mountDelegations({
    "admin.delegation.search": () => [current],
    "admin.delegation.update": () => {
      current = paused;
      return unknown ? rpcFailure(500, undefined, "服务暂时不可用") : done;
    },
  });
  fireEvent.click(screen.getByRole("button", { name: "暂停" }));
  expect(await screen.findByRole("button", { name: "恢复" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "暂停" })).not.toBeInTheDocument();
  if (unknown) {
    expect(screen.getByText(/操作结果尚未确认/).closest("[role=alert]")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: /刷\s*新/ }));
    await waitFor(() => expect(inputs("search")).toHaveLength(3));
    expect(screen.queryByText(/操作结果尚未确认/)).not.toBeInTheDocument();
  }
  expect(inputs("update")).toEqual([{ id: row.id, data: { status: 2 } }]);
});

it("preserves the label for an organization found by remote search across filter collapse", async () => {
  const remote = { id: 12, orgCode: "FIN", orgName: "财务部", isDelete: false };
  const { user, inputs } = await mountDelegations({
    "admin.delegation.selectOrganizations": ({ search }) => (search === "财务" ? [remote] : [row.organizationScope]),
  });
  const toggle = () => screen.getByRole("button", { name: /更多筛选/ });
  await user.click(toggle());
  const organization = screen.getByRole("combobox", { name: "组织筛选" });
  await user.type(organization, "财务");
  await selectAntdOption(organization, "财务部（FIN）");
  await waitFor(() => expect(inputs("search").at(-1)).toEqual({ orgCodes: ["FIN"] }));
  await user.click(toggle());
  expect(screen.queryByRole("combobox", { name: "组织筛选" })).not.toBeInTheDocument();
  await user.click(toggle());
  expect(organization.closest(".ant-select")).toHaveTextContent("财务部（FIN）");
  expect(inputs("selectOrganizations")).toEqual([{ purpose: "filter" }, { purpose: "filter", search: "财务" }]);
});

it("keeps the editor open and sends one update while a submit is pending", async () => {
  const response = Promise.withResolvers<typeof done>();
  let current = row;
  const { user, inputs } = await mountDelegations({
    "admin.delegation.search": () => [current],
    "admin.delegation.update": async ({ data }) => {
      const result = await response.promise;
      current = { ...current, description: data.description ?? null };
      return result;
    },
  });
  await user.click(screen.getByRole("button", { name: "编辑" }));
  const dialog = within(await screen.findByRole("dialog"));
  const save = dialog.getByRole("button", { name: /确\s*定/ });
  fillField(dialog.getByLabelText("说明"), "更新的说明");
  fireEvent.click(save);
  fireEvent.click(save);
  try {
    await waitFor(() => expect(inputs("update")).toHaveLength(1));
    await user.click(dialog.getByRole("button", { name: /取\s*消/ }));
    await user.keyboard("{Escape}");
    expect(dialog.getByLabelText("说明")).toBeVisible();
    expect(screen.getByRole("button", { name: "新建委托", hidden: true })).toBeDisabled();
  } finally {
    response.resolve(done);
  }
  expect(await screen.findByRole("cell", { name: "更新的说明" })).toBeVisible();
  expect(inputs("update")).toHaveLength(1);
});

it("identifies the people and application before ending a delegation", async () => {
  const { user, inputs } = await mountDelegations({
    "admin.delegation.update": () => done,
  });
  await user.click(screen.getByRole("button", { name: /^结\s*束$/ }));
  const dialog = within(await screen.findByRole("dialog"));
  expect(dialog.getByText(/Alice → Bob.*报销应用.*结束后不可恢复/)).toBeVisible();
  expect(inputs("update")).toEqual([]);
  await user.click(dialog.getByRole("button", { name: "确认结束" }));
  await waitFor(() => expect(inputs("update")).toEqual([{ id: row.id, data: { status: 3 } }]));
});

it("distinguishes expired, future and inclusive-end delegations and keeps deleted history read-only", async () => {
  vi.spyOn(Date, "now").mockReturnValue(new Date("2026-10-20T12:00:00Z").getTime());
  const endTime = "2026-10-20T11:59:59Z";
  const { inputs } = await mountDelegations({
    "admin.delegation.search": () => [
      { ...paused, endTime },
      { ...paused, id: 9, description: "未来代办", startTime: "2026-10-21T00:00:00Z" },
      { ...paused, id: 10, description: "闭区间截止点", endTime: "2026-10-20T12:00:00Z" },
      {
        ...row,
        id: 8,
        status: 3,
        description: "结束历史",
        endTime,
        client: { ...row.client, isDelete: true },
        allowedActions: { edit: denied, pause: denied, resume: denied, end: denied },
      },
    ],
  });
  const expired = within(screen.getByRole("row", { name: /出差代办/ }));
  expect(expired.getByText("已到期")).toBeVisible();
  expect(expired.getByText("暂停", { selector: ".ant-tag" })).toBeVisible();
  expect(screen.getByRole("row", { name: /未来代办/ })).toHaveTextContent("未开始");
  expect(screen.getByRole("row", { name: /闭区间截止点/ })).toHaveTextContent("期间内");
  const history = within(screen.getByRole("row", { name: /结束历史/ }));
  expect(history.getByText("已到期")).toBeVisible();
  expect(history.queryByRole("button", { name: /编辑|暂停|恢复|结束/ })).not.toBeInTheDocument();
  await selectAntdOption(screen.getByRole("combobox", { name: "委托状态" }), "已到期");
  await waitFor(() => expect(inputs("search").at(-1)).toMatchObject({ statuses: [1, 2] }));
  for (const label of ["结束历史", "未来代办", "闭区间截止点"])
    expect(screen.queryByText(label)).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "恢复" })).toBeEnabled();
  await selectAntdOption(screen.getByRole("combobox", { name: "委托状态" }), "未开始");
  expect(await screen.findByRole("row", { name: /未来代办/ })).toHaveTextContent("暂停");
  expect(screen.queryByText("出差代办")).not.toBeInTheDocument();
  await selectAntdOption(screen.getByRole("combobox", { name: "委托状态" }), "暂停");
  expect(await screen.findByRole("row", { name: /出差代办/ })).toHaveTextContent("已到期");
  expect(screen.getByRole("row", { name: /未来代办/ })).toHaveTextContent("未开始");
  expect(screen.queryByText("结束历史")).not.toBeInTheDocument();
  expect(inputs("search").at(-1)).toMatchObject({ statuses: [2] });
});
