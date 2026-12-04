import AuditLogTable from "@admin/components/audit/AuditLogTable";
import { auditActionOptions } from "@admin/components/audit/auditLogDisplay";
import { searchAuditLogs } from "@admin/services/audit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import { fireEvent, render, screen, waitFor, within } from "~admin/test/render";

vi.mock("@admin/services/audit", () => ({ searchAuditLogs: vi.fn() }));

it("copies audit correlation IDs from the detail drawer without a system log link", async () => {
  const requestId = "req-audit-1";
  const traceId = "0123456789abcdef0123456789abcdef";
  vi.mocked(searchAuditLogs).mockResolvedValue({
    result: [
      {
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
        requestId,
        traceId,
        ip: null,
        userAgent: null,
        route: null,
        method: null,
        details: {},
      },
    ],
    total: 1,
    pages: 1,
    pageNum: 1,
    pageSize: 20,
  });

  const { user } = render(<AuditLogTable />);
  await user.click(await screen.findByRole("button", { name: "详情" }));
  const drawer = within(await screen.findByRole("dialog"));

  for (const id of [requestId, traceId]) {
    const cell = drawer.getByRole("cell", { name: new RegExp(id) });
    await user.click(within(cell).getByRole("button", { name: "复制" }));
    expect(await navigator.clipboard.readText()).toBe(id);
  }
  expect(drawer.queryByRole("link", { name: /系统日志/ })).not.toBeInTheDocument();
});

describe("audit filters", () => {
  beforeEach(() =>
    vi.mocked(searchAuditLogs).mockResolvedValue({ result: [], total: 100, pages: 5, pageNum: 1, pageSize: 20 }),
  );

  it("combines advanced and common filters, resets pagination and clears all conditions", async () => {
    const { user } = render(<AuditLogTable />);
    const actionOptions = auditActionOptions.slice(0, 2);
    const last = () => vi.mocked(searchAuditLogs).mock.lastCall?.[0];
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
    const before = vi.mocked(searchAuditLogs).mock.calls.length;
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
