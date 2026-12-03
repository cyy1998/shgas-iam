import { HttpResponse, http } from "msw";
import { describe, expect, it } from "vitest";
import { fillField, selectAntdOption } from "~admin/test/mocks/factories";
import { server } from "~admin/test/mocks/server";
import { screen, waitFor, within } from "~admin/test/render";
import { registerAdminAppLifecycle } from "~admin/test/render-app";
import { registerMswLifecycle } from "~admin/test/setup-msw";
import { assignments, editRole, mutation, profile, reads, registerRoleMutationFixture, role } from "./role-journey";

registerMswLifecycle();
registerAdminAppLifecycle();

describe("Role inline profile", () => {
  registerRoleMutationFixture();
  it("keeps drafts across log tabs and cancels without writing", async () => {
    const requests = mutation("update");
    const { user } = await assignments();
    await user.click(profile().getByRole("button", { name: /编\s*辑/ }));
    expect(profile().queryByRole("textbox", { name: "角色编码" })).not.toBeInTheDocument();
    expect(profile().queryByRole("combobox", { name: "所属应用" })).not.toBeInTheDocument();
    const name = profile().getByRole("textbox", { name: "角色名称" });
    fillField(name, "未保存草稿");
    await user.click(screen.getByRole("tab", { name: "操作日志" }));
    await user.click(screen.getByRole("tab", { name: "角色信息" }));
    expect(name).toHaveValue("未保存草稿");
    await user.click(profile().getByRole("button", { name: /取\s*消/ }));
    await user.click(profile().getByRole("button", { name: /编\s*辑/ }));
    expect(profile().getByRole("textbox", { name: "角色名称" })).toHaveValue(role.roleName);
    expect(requests).toEqual([]);
  });

  it("clears a description with null and submits only the touched field", async () => {
    server.use(
      http.get("*/rpc/admin.role.detail", () =>
        HttpResponse.json([{ result: { data: { ...role, description: "原描述" } } }]),
      ),
    );
    const requests = mutation("update");
    const { user } = await editRole();
    await user.clear(profile().getByRole("textbox", { name: "描述" }));
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("角色已更新")).toBeVisible();
    expect(requests).toEqual([{ "0": { roleCode: "reader", data: { description: null } } }]);
  });

  it("rejects untouched or blank-name saves without writing", async () => {
    const requests = mutation("update");
    const { user } = await editRole();
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("请先编辑需要保存的字段")).toBeVisible();
    const name = profile().getByRole("textbox", { name: "角色名称" });
    fillField(name, "   ");
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await profile().findByText("请输入角色名称")).toBeVisible();
    expect(requests).toEqual([]);
  });

  it("discards an unsaved draft when closing and reopening the role", async () => {
    const requests = mutation("update");
    const { user } = await editRole();
    fillField(profile().getByRole("textbox", { name: "角色名称" }), "草稿");
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "关闭" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "编辑" }));
    const reopened = within(await screen.findByRole("region", { name: "基本信息" }));
    expect(await reopened.findByRole("textbox", { name: "角色名称" })).toHaveValue(role.roleName);
    expect(requests).toEqual([]);
  });

  it("locks closing, tab changes and assignment writes while saving", async () => {
    let finishSave: () => void = () => {};
    const savingGate = new Promise<void>((resolve) => {
      finishSave = resolve;
    });
    const requests: unknown[] = [];
    server.use(
      http.post("*/rpc/admin.role.update", async ({ request }) => {
        requests.push(await request.json());
        await savingGate;
        return HttpResponse.json([{ result: { data: { changed: true, result: null } } }]);
      }),
    );
    const { user } = await editRole();
    try {
      fillField(profile().getByRole("textbox", { name: "角色名称" }), "修改");
      await user.click(profile().getByRole("button", { name: /保\s*存/ }));
      await waitFor(() => expect(requests).toHaveLength(1));
      expect(profile().getByRole("button", { name: /取\s*消/ })).toBeDisabled();
      expect(profile().getByRole("textbox", { name: "角色名称" })).toBeDisabled();
      expect(screen.getByRole("region", { name: "分配对象" })).toHaveAttribute("inert");
      expect(screen.getByRole("tab", { name: "操作日志" })).toHaveAttribute("aria-disabled", "true");
      expect(within(screen.getByRole("dialog")).queryByRole("button", { name: "关闭" })).not.toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(screen.getByRole("dialog")).toBeVisible();
    } finally {
      finishSave();
    }
    await waitFor(() => expect(profile().queryByRole("textbox", { name: "角色名称" })).not.toBeInTheDocument());
    expect(requests).toHaveLength(1);
  });

  it("exits editing after a saved update even if refreshing the detail fails", async () => {
    const requests = mutation("update");
    const { user } = await editRole();
    const searchesBefore = reads.search.mock.calls.length;
    server.use(
      http.get("*/rpc/admin.role.detail", () =>
        HttpResponse.json([{ error: { message: "详情不可用", code: -32603, data: { httpStatus: 503 } } }], {
          status: 503,
        }),
      ),
    );
    fillField(profile().getByRole("textbox", { name: "角色名称" }), "修改");
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText(/角色已保存，但详情刷新失败/)).toBeVisible();
    expect(profile().queryByRole("textbox", { name: "角色名称" })).not.toBeInTheDocument();
    await waitFor(() => expect(reads.search.mock.calls.length).toBeGreaterThan(searchesBefore));
    expect(requests).toHaveLength(1);
  });

  it("includes an explicitly edited status", async () => {
    const requests = mutation("update");
    const { user } = await editRole();
    await selectAntdOption(profile().getByRole("combobox", { name: "状态" }), "暂停");
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("角色已更新")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { roleCode: "reader", data: { status: 2 } } }]);
  });
  it("completes a no-op edit and omits untouched status", async () => {
    const requests = mutation("update", false);
    const { user } = await editRole();
    const name = profile().getByRole("textbox", { name: "角色名称" });
    fillField(name, "临时草稿");
    fillField(name, role.roleName);
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("无需修改")).toBeInTheDocument();
    expect(requests).toEqual([{ "0": { roleCode: "reader", data: { roleName: role.roleName } } }]);
    await waitFor(() => expect(profile().queryByRole("textbox", { name: "角色名称" })).not.toBeInTheDocument());
    expect(reads.detail.mock.calls.length).toBeGreaterThan(1);
  });

  it.each([404, 409])("keeps an ordinary rejected edit open (%s)", async (status) => {
    const requests = mutation("update", false, status);
    const { user } = await editRole();
    const name = profile().getByRole("textbox", { name: "角色名称" });
    fillField(name, `${role.roleName}草稿`);
    await user.click(profile().getByRole("button", { name: /保\s*存/ }));
    expect(await screen.findByText("角色写入失败")).toBeInTheDocument();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(requests).toHaveLength(1);
    expect(name).toHaveValue(`${role.roleName}草稿`);
    expect(reads.detail).toHaveBeenCalledTimes(1);
  });
});
