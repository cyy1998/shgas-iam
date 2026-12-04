import { RoleAssignmentTargetType } from "@iam/contracts";
import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { confirmModal, findModal } from "~admin/test/mocks/factories";
import { server } from "~admin/test/mocks/server";
import { screen, waitFor, within } from "~admin/test/render";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { assignment, assignments, mutation, page, reads, registerRoleMutationFixture } from "./role-journey";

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

  it("closes a committed assignment creation and retains the repair warning", async () => {
    const requests = mutation("assignments.create", false, 500, true);
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "新增分配" }));
    const form = await findModal("新增角色分配");
    await user.click(form.getByRole("combobox", { name: "" }));
    await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
    await user.click(form.getByRole("button", { name: /确\s*定/ }));
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
    expect(await screen.findByText("操作已生效，但后续处理失败，请刷新确认并联系管理员修复")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.queryByText("新增角色分配", { selector: ".ant-modal-title" })).not.toBeInTheDocument(),
    );
    expect(requests).toHaveLength(1);
  });

  it("creates an assignment and refreshes the committed detail", async () => {
    const requests = mutation("assignments.create");
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "新增分配" }));
    const form = await findModal("新增角色分配");
    await user.click(form.getByRole("combobox", { name: "" }));
    await user.click(await screen.findByText("授权根 A (ROOT-A)", { exact: true }));
    await user.click(form.getByRole("button", { name: /确\s*定/ }));
    expect(await screen.findByText("分配已创建")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
  });

  it.each([true, false])("reports assignment scope changed=%s", async (changed) => {
    const requests = mutation("assignments.updateScope", changed);
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "含下级" }));
    expect(await screen.findByText(changed ? "作用范围已更新" : "无需修改")).toBeInTheDocument();
    expect(requests).toEqual([
      {
        "0": {
          roleCode: "reader",
          assignmentId: 10,
          includeDescendants: true,
        },
      },
    ]);
  });
  it("refreshes an assignment committed failure without replay or losing its warning", async () => {
    const requests = mutation("assignments.updateScope", false, 500, true);
    const { user } = await assignments();
    await user.click(screen.getByRole("button", { name: "含下级" }));
    await waitFor(() => expect(reads.detail.mock.calls.length).toBeGreaterThan(1));
    await waitFor(() => expect(reads.assignments.mock.calls.length).toBeGreaterThan(1));
    expect(await screen.findByText("操作已生效，但后续处理失败，请刷新确认并联系管理员修复")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });
  it("deletes an assignment and refreshes its list", async () => {
    const requests = mutation("assignments.delete");
    const { user } = await assignments();
    await user.click(within(screen.getByRole("region", { name: "分配对象" })).getByText("删除"));
    await confirmModal("删除 组织 分配？");
    expect(await screen.findByText("分配已删除")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
  });
});
