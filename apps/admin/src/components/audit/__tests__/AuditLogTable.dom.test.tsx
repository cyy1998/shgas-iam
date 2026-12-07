import AuditLogTable from "@admin/components/audit/AuditLogTable";
import { auditActionOptions } from "@admin/components/audit/auditLogDisplay";
import type {
  AuditLogSearchParams,
  AuditLogVo,
  searchAuditLogs as searchAuditLogsService,
} from "@admin/services/audit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import { act, fireEvent, render, screen, waitFor, within } from "~admin/test/render";

const searchAuditLogs = vi.hoisted(() =>
  vi.fn<(input: AuditLogSearchParams) => Promise<Awaited<ReturnType<typeof searchAuditLogsService>>>>(),
);

vi.mock("@admin/services/audit", () => ({ searchAuditLogs }));

const auditEntry = {
  id: 1,
  eventTime: "2026-11-01T00:00:00.000Z",
  action: "admin.user.update",
  outcome: "success",
  actorType: "admin",
  actorUserId: 1,
  actorUsername: "admin",
  actorClientCode: null,
  actorSystemKey: null,
  targetType: "user",
  targetId: 2,
  targetCode: "zhangsan",
  sourceApp: "iam-admin",
  requestId: "req-audit-1",
  traceId: "0123456789abcdef0123456789abcdef",
  ip: null,
  userAgent: null,
  route: null,
  method: null,
  details: {},
} satisfies AuditLogVo;

function auditPage(requestId: string | null, pageNum = 1) {
  return { result: [{ ...auditEntry, requestId }], total: 40, pages: 2, pageNum, pageSize: 20 };
}

beforeEach(() => {
  searchAuditLogs.mockReset();
});

it("copies audit correlation IDs from the detail drawer without a system log link", async () => {
  searchAuditLogs.mockResolvedValue(auditPage(auditEntry.requestId));
  const { user } = render(<AuditLogTable />);
  await user.click(await screen.findByRole("button", { name: "详情" }));
  const drawer = within(await screen.findByRole("dialog"));

  for (const id of [auditEntry.requestId, auditEntry.traceId]) {
    const cell = drawer.getByRole("cell", { name: new RegExp(id) });
    await user.click(within(cell).getByRole("button", { name: "复制" }));
    expect(await navigator.clipboard.readText()).toBe(id);
  }
  expect(drawer.queryByRole("link", { name: /系统日志/ })).not.toBeInTheDocument();
});

it("reloads a switched entity from the first page, closes its old detail, and ignores late failures", async () => {
  const pending = Promise.withResolvers<ReturnType<typeof auditPage>>();
  searchAuditLogs.mockImplementation(({ pageNum, conditions }) => {
    if (conditions.targetId === 7 && pageNum === 2) return pending.promise;
    return Promise.resolve(auditPage(`req-${conditions.targetId}`, pageNum));
  });

  const { rerender, user } = render(
    <AuditLogTable search={false} fixedConditions={{ targetType: "role", targetId: 7 }} />,
  );
  await user.click(await screen.findByRole("button", { name: "详情" }));
  const drawer = await screen.findByRole("dialog");
  expect(within(drawer).getByRole("cell", { name: /req-7/ })).toBeVisible();
  await user.click(within(drawer).getByRole("button", { name: /close|关闭/i }));
  fireEvent.click(await screen.findByRole("button", { name: "页 2" }));
  await waitFor(() => expect(searchAuditLogs).toHaveBeenLastCalledWith(expect.objectContaining({ pageNum: 2 })));
  // Keep the detail open across the entity switch while page two is loading.
  fireEvent.click(screen.getByRole("button", { name: "详情" }));
  expect(await screen.findByRole("dialog")).toBeVisible();

  rerender(<AuditLogTable search={false} fixedConditions={{ targetType: "role", targetId: 8 }} />);
  expect(await screen.findByText("req-8")).toBeVisible();
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(searchAuditLogs).toHaveBeenLastCalledWith({
    pageNum: 1,
    pageSize: 20,
    conditions: { targetType: "role", targetId: 8 },
  });
  await act(async () => pending.reject(new Error("旧请求失败")));
  expect(screen.queryByText("旧请求失败")).not.toBeInTheDocument();
  expect(screen.getByText("req-8")).toBeVisible();
});

it("replaces stale rows with an inline error and retries from an embedded table", async () => {
  searchAuditLogs
    .mockResolvedValueOnce(auditPage("req-before"))
    .mockRejectedValueOnce(new Error("审计服务暂不可用"))
    .mockResolvedValueOnce(auditPage("req-recovered", 2));
  const { user } = render(<AuditLogTable search={false} />);
  expect(await screen.findByText("req-before")).toBeVisible();
  await user.click(screen.getByRole("button", { name: "页 2" }));
  expect(await screen.findByText("审计服务暂不可用")).toBeVisible();
  expect(screen.queryByText("req-before")).not.toBeInTheDocument();
  expect(screen.queryByText("暂无审计日志")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /重\s*试/ }));
  expect(await screen.findByText("req-recovered")).toBeVisible();
  expect(screen.queryByText("审计服务暂不可用")).not.toBeInTheDocument();
  expect(searchAuditLogs).toHaveBeenLastCalledWith({ pageNum: 2, pageSize: 20, conditions: {} });
});

describe("audit filters", () => {
  beforeEach(() => {
    searchAuditLogs.mockResolvedValue({ result: [], total: 100, pages: 5, pageNum: 1, pageSize: 20 });
  });

  it("submits all pending text filters together and clears a committed field immediately", async () => {
    const { user } = render(<AuditLogTable />);
    await waitFor(() => expect(searchAuditLogs).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: /更多筛选/ }));
    const request = screen.getByRole("searchbox", { name: "Request ID" });
    const trace = screen.getByRole("searchbox", { name: "Trace ID" });
    fillField(request, " req-1 ");
    fillField(trace, " trace-1 ");
    expect(searchAuditLogs).toHaveBeenCalledTimes(1);
    await user.type(trace, "{Enter}");
    await waitFor(() =>
      expect(searchAuditLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ conditions: { requestId: "req-1", traceId: "trace-1" } }),
      ),
    );
    expect(searchAuditLogs).toHaveBeenCalledTimes(2);
    expect(request).toHaveValue("req-1");

    fillField(trace, "trace-draft");
    await user.clear(request);
    await waitFor(() =>
      expect(searchAuditLogs).toHaveBeenLastCalledWith(expect.objectContaining({ conditions: { traceId: "trace-1" } })),
    );
    expect(trace).toHaveValue("trace-draft");
    expect(searchAuditLogs).toHaveBeenCalledTimes(3);

    await user.click(screen.getByRole("button", { name: "页 2" }));
    await waitFor(() => expect(searchAuditLogs).toHaveBeenLastCalledWith(expect.objectContaining({ pageNum: 2 })));
    await user.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() =>
      expect(searchAuditLogs).toHaveBeenLastCalledWith(expect.objectContaining({ pageNum: 1, conditions: {} })),
    );
  });

  it("combines advanced and common filters, resets pagination and clears all conditions", async () => {
    const { user } = render(<AuditLogTable />);
    const actionOptions = auditActionOptions.slice(0, 2);
    const last = () => searchAuditLogs.mock.lastCall?.[0];
    const more = () => fireEvent.click(screen.getByRole("button", { name: /更多筛选/ }));
    fireEvent.click(await screen.findByRole("button", { name: "页 2" }));
    await waitFor(() => expect(last()).toMatchObject({ pageNum: 2 }));
    await user.click(screen.getByRole("combobox", { name: "动作" }));
    for (const { label } of actionOptions) await user.click(await screen.findByTitle(label));
    await user.keyboard("{Escape}");
    const actions = actionOptions.map(({ value }) => value);
    await waitFor(() => expect(last()).toMatchObject({ pageNum: 1, conditions: { actions } }));
    more();
    await selectAntdOption(screen.getByRole("combobox", { name: "目标类型" }), "组织责任任命");
    const request = screen.getByRole("searchbox", { name: "Request ID" });
    const before = searchAuditLogs.mock.calls.length;
    fillField(request, " req-1 ");
    expect(searchAuditLogs).toHaveBeenCalledTimes(before);
    await user.type(request, "{Enter}");
    const advanced = { actions, targetType: "organization_responsibility_assignment", requestId: "req-1" };
    await waitFor(() => expect(last()?.conditions).toEqual(advanced));
    more();
    await selectAntdOption(screen.getByRole("combobox", { name: "结果" }), "失败");
    await waitFor(() => expect(last()?.conditions).toEqual({ ...advanced, outcome: "failure" }));

    for (const [placeholder, value] of [
      ["开始时间", "2026-11-01 10:00:00"],
      ["结束时间", "2026-11-02 12:00:00"],
    ]) {
      const input = screen.getByPlaceholderText(placeholder);
      await user.click(input);
      fillField(input, value);
      await user.keyboard("{Enter}");
    }
    await waitFor(() =>
      expect(last()?.conditions).toMatchObject({
        eventTimeFrom: new Date("2026-11-01T10:00:00"),
        eventTimeTo: new Date("2026-11-02T12:00:00"),
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "清除筛选" }));
    await waitFor(() => expect(last()?.conditions).toEqual({}));
    more();
    expect(screen.getByRole("searchbox", { name: "Request ID" })).toHaveValue("");
  });

  it("keeps fixed conditions authoritative when filters are changed and when embedded", async () => {
    const { unmount } = render(<AuditLogTable fixedConditions={{ targetType: "role", targetId: 7 }} />);
    const more = await screen.findByRole("button", { name: "更多筛选" });
    fireEvent.click(more);
    await selectAntdOption(screen.getByRole("combobox", { name: "目标类型" }), "组织责任任命");
    await waitFor(() =>
      expect(searchAuditLogs).toHaveBeenLastCalledWith(
        expect.objectContaining({ conditions: { targetType: "role", targetId: 7 } }),
      ),
    );
    unmount();
    render(<AuditLogTable search={false} fixedConditions={{ targetType: "role", targetId: 8 }} pageSize={10} />);
    await waitFor(() =>
      expect(searchAuditLogs).toHaveBeenLastCalledWith({
        pageNum: 1,
        pageSize: 10,
        conditions: { targetType: "role", targetId: 8 },
      }),
    );
    expect(screen.queryByRole("button", { name: /更多筛选/ })).not.toBeInTheDocument();
  });
});
