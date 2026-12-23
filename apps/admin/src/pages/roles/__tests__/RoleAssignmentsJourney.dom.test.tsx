import { RoleAssignmentTargetType } from "@iam/contracts-core";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { confirmModal, findModal } from "~admin/test/mocks/factories";
import { mockAdminRpc, rpcFailure } from "~admin/test/mocks/rpc";
import { server } from "~admin/test/mocks/server";
import { screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { assignment, assignments, mutation, page, reads, registerRoleMutationFixture, role } from "./role-journey";

registerMswLifecycle();

describe("Role assignments", () => {
  registerRoleMutationFixture();
  it("omits internal IDs for active Employment and deleted Organization targets", async () => {
    const targets = [
      { targetType: RoleAssignmentTargetType.Employment, status: 1, name: "张三 / 运营部 / 职员", internalId: 42 },
      { targetType: RoleAssignmentTargetType.Organization, status: null, name: "已删除对象", internalId: 43 },
    ];
    const rows = targets.map(({ targetType, status, name, internalId }, index) => ({
      ...assignment,
      id: assignment.id + index,
      targetType,
      target: { id: internalId, code: String(internalId), name, status },
    }));
    server.use(
      http.get("*/rpc/admin.role.assignments.search", () =>
        HttpResponse.json([{ result: { data: { result: rows, total: rows.length } } }]),
      ),
    );
    const { user } = await page();
    await user.click(screen.getByRole("button", { name: "详情" }));
    const panel = within(await screen.findByRole("region", { name: "分配对象" }));
    for (const { name, internalId } of targets) {
      expect(await panel.findByText(name)).toBeVisible();
      expect(panel.queryByText(String(internalId))).not.toBeInTheDocument();
    }
  });

  it("creates an assignment and rereads detail", async () => {
    const requests = mutation("assignments.create");
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "新增分配" }));
    const form = await findModal("新增角色分配");
    await user.click(form.getByRole("combobox", { name: "" }));
    await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
    await user.click(form.getByRole("button", { name: /确\s*定/ }));
    expect(await screen.findByText("分配已创建")).toBeVisible();
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() =>
      expect(screen.queryByText("新增角色分配", { selector: ".ant-modal-title" })).not.toBeInTheDocument(),
    );
    expect(requests).toHaveLength(1);
  });

  it.each([
    [true, undefined, "作用范围已更新"],
    [false, undefined, "无需修改"],
    [false, 500, "角色写入失败"],
  ] as const)("reports an assignment scope write with changed=%s and HTTP %s", async (changed, status, feedback) => {
    const requests = mutation("assignments.updateScope", changed, status);
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "含下级" }));
    expect(await screen.findByText(feedback)).toBeVisible();
    if (status) {
      expect(reads.detail).toHaveBeenCalledTimes(1);
      expect(reads.assignments).toHaveBeenCalledTimes(1);
    } else {
      await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
      await waitFor(() => expect(reads.assignments.mock.calls.length).toBeGreaterThan(1));
    }
    expect(requests).toEqual([{ "0": { roleCode: "reader", assignmentId: 10, includeDescendants: true } }]);
  });
  it("deletes an assignment and refreshes its list", async () => {
    const requests = mutation("assignments.delete");
    const { user } = await assignments();
    await user.click(within(screen.getByRole("region", { name: "分配对象" })).getByText("删除"));
    await confirmModal("删除 组织 分配？");
    expect(await screen.findByText("分配已删除")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });

  it("blocks a second scope submission while the first is pending", async () => {
    const gate = Promise.withResolvers<{ changed: true; result: null }>();
    const rpc = mockAdminRpc({
      "admin.role.search": () => ({ result: [role], total: 1 }),
      "admin.role.detail": () => role,
      "admin.role.assignments.search": () => ({ result: [assignment], total: 1 }),
      "admin.role.assignments.updateScope": () => gate.promise,
    });
    server.use(rpc.handler);
    const { user } = await assignments();
    const toggle = screen.getByRole("button", { name: "含下级" });
    try {
      await user.click(toggle);
      await waitFor(() => expect(toggle).toBeDisabled());
      expect(toggle).toHaveAccessibleDescription("正在更新组织范围");
      await waitFor(() => expect(rpc.collectMutationRequests()).toHaveLength(1));
      await user.click(toggle);
      expect(rpc.collectMutationRequests()).toHaveLength(1);
    } finally {
      gate.resolve({ changed: true, result: null });
    }
    expect(await screen.findByText("作用范围已更新")).toBeVisible();
  });

  it("returns to the previous assignment page and preserves detail after a failed refresh", async () => {
    let deleted = false;
    const lastAssignment = { ...assignment, id: 11, target: { name: "分部", code: "BRANCH" } };
    server.use(
      mockAdminRpc({
        "admin.role.search": () => ({ result: [role], total: 1 }),
        "admin.role.detail": (input) => reads.detail(input) ?? role,
        "admin.role.assignments.search": ({ query: { pageNum } }) => ({
          result: pageNum === 2 ? (deleted ? [] : [lastAssignment]) : [assignment],
          total: deleted ? 10 : 11,
        }),
        "admin.role.assignments.delete": () => {
          deleted = true;
          reads.detail.mockReturnValue(rpcFailure(503, undefined, "详情不可用"));
          return { changed: true, result: null };
        },
      }).handler,
    );
    const { user } = await assignments();
    const panel = within(screen.getByRole("region", { name: "分配对象" }));
    await user.click(panel.getByRole("button", { name: "下一页" }));
    await panel.findByText("分部");
    await user.click(panel.getByRole("button", { name: "删除" }));
    await confirmModal("删除 组织 分配？");
    expect(await screen.findByText(/详情不可用/)).toBeVisible();
    expect(await panel.findByText("总部")).toBeVisible();
  });

  it("ignores stale filter errors on reset and refreshes rows across repeated resets", async () => {
    const staleFilter = Promise.withResolvers<ReturnType<typeof rpcFailure>>();
    const firstReset = Promise.withResolvers<{ result: (typeof assignment)[]; total: number }>();
    const freshRow = { ...assignment, id: 12, target: { name: "最新分部", code: "FRESH" } };
    let searchCount = 0;
    server.use(
      mockAdminRpc({
        "admin.role.search": () => ({ result: [role], total: 1 }),
        "admin.role.detail": () => role,
        "admin.role.assignments.search": ({ query: { conditions } }) => {
          searchCount += 1;
          if (searchCount === 1) return { result: [assignment], total: 1 };
          if (conditions?.fuzzyConditions?.text === "旧条件") return staleFilter.promise;
          if (searchCount === 3) return firstReset.promise;
          return { result: [freshRow], total: 1 };
        },
      }).handler,
    );
    const { user } = await assignments();
    const panel = within(screen.getByRole("region", { name: "分配对象" }));
    expect(await panel.findByText("总部")).toBeVisible();

    await user.type(panel.getByPlaceholderText("搜索对象名称或编码"), "旧条件");
    await user.click(panel.getByRole("button", { name: /查\s*询/ }));
    await waitFor(() => expect(searchCount).toBe(2));

    await user.click(panel.getByRole("button", { name: /重\s*置/ }));
    staleFilter.resolve(rpcFailure(500, undefined, "过期筛选失败"));
    await waitFor(() => expect(searchCount).toBe(3));
    expect(screen.queryByText("过期筛选失败")).not.toBeInTheDocument();

    await user.click(panel.getByRole("button", { name: /重\s*置/ }));
    firstReset.resolve({ result: [{ ...assignment, id: 13, target: { name: "过期重置", code: "OLD" } }], total: 1 });
    expect(await panel.findByText("最新分部")).toBeVisible();
    expect(panel.queryByText("过期重置")).not.toBeInTheDocument();
    expect(searchCount).toBe(4);
  });
});
