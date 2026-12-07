import RoleFormModal from "@admin/pages/roles/components/RoleFormModal";
import type { ComponentProps } from "react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fillField } from "~admin/test/mocks/factories";
import { cleanup, fireEvent, render, screen, waitFor, within } from "~admin/test/render";

const createRole = vi.hoisted(() => vi.fn());
const requestClientOptions = vi.hoisted(() => vi.fn());
vi.mock("@admin/services/role", () => ({ createRole }));
vi.mock("@admin/pages/roles/role-selectors", () => ({ requestClientOptions }));
afterEach(cleanup);
beforeEach(() => {
  requestClientOptions.mockReset().mockResolvedValue([
    { label: "采招系统", value: "tender" },
    { label: "门户", value: "portal" },
    { label: "长编码应用", value: "x".repeat(64) },
  ]);
  createRole.mockReset().mockResolvedValue({ changed: true, result: { roleCode: "tender:admin" } });
});

function Harness({ onSuccess }: Pick<ComponentProps<typeof RoleFormModal>, "onSuccess">) {
  const [open, setOpen] = useState(true);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        重新创建
      </button>
      <RoleFormModal open={open} onOpenChange={setOpen} onSuccess={onSuccess} />
    </>
  );
}

async function setup() {
  const onSuccess = vi.fn();
  const view = render(<Harness onSuccess={onSuccess} />);
  const dialog = within(await screen.findByRole("dialog"));
  const selectClient = async (name: string) => {
    await view.user.click(dialog.getByRole("combobox", { name: "所属应用" }));
    await view.user.click(await screen.findByText(name, { selector: ".ant-select-item-option-content" }));
  };
  await selectClient("采招系统");
  fillField(dialog.getByRole("textbox", { name: "角色名称" }), "管理员");
  return { ...view, dialog, selectClient, onSuccess };
}

describe("RoleFormModal application prefix", () => {
  it("queries applications once for consecutive search input", async () => {
    const { dialog } = await setup();
    const search = dialog.getByRole("combobox", { name: "所属应用" });
    requestClientOptions.mockClear();
    fireEvent.change(search, { target: { value: "门" } });
    fireEvent.change(search, { target: { value: "门户" } });
    await waitFor(() =>
      expect(requestClientOptions).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ keyWords: "门户" }),
        expect.anything(),
      ),
    );
  });

  it("replaces the prefix while keeping the suffix and role name", async () => {
    const { user, dialog, selectClient, onSuccess } = await setup();
    fillField(dialog.getByRole("textbox", { name: "角色编码" }), "admin");
    await selectClient("门户");
    createRole.mockResolvedValueOnce({ changed: true, result: { roleCode: "portal:admin" } });
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("portal:admin"));
    expect(createRole).toHaveBeenCalledExactlyOnceWith({
      roleKind: "basic",
      roleType: "client",
      clientCode: "portal",
      roleCode: "portal:admin",
      roleName: "管理员",
      status: 1,
      description: null,
    });
  });

  it("accepts a pasted complete code without repeating its prefix", async () => {
    const { user, dialog, onSuccess } = await setup();
    await user.click(dialog.getByRole("textbox", { name: "角色编码" }));
    await user.paste(" tender:admin ");
    await user.click(dialog.getByRole("button", { name: "确 定" }));
    await waitFor(() => expect(onSuccess).toHaveBeenCalledWith("tender:admin"));
    expect(createRole).toHaveBeenCalledWith(expect.objectContaining({ roleCode: "tender:admin" }));
  });

  it("validates prefix and suffix lengths, then resets the form when reopened", async () => {
    const { user, dialog, selectClient } = await setup();
    const suffix = () => dialog.getByRole("textbox", { name: "角色编码" });
    const submit = () => user.click(dialog.getByRole("button", { name: "确 定" }));
    for (const [value, error] of [
      ["   ", "请输入角色编码"],
      ["a".repeat(58), "角色编码含应用前缀不能超过 64 个字符"],
    ]) {
      fillField(suffix(), value);
      await submit();
      await waitFor(() => expect(dialog.getByText(error)).toBeVisible());
      expect(createRole).not.toHaveBeenCalled();
    }
    await selectClient("长编码应用");
    fillField(suffix(), "a".repeat(57));
    await submit();
    await waitFor(() => expect(dialog.getByText("角色编码含应用前缀不能超过 64 个字符")).toBeVisible());
    expect(createRole).not.toHaveBeenCalled();
    await selectClient("采招系统");
    await submit();
    await waitFor(() =>
      expect(createRole).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ roleCode: `tender:${"a".repeat(57)}` }),
      ),
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await user.click(screen.getByRole("button", { name: "重新创建" }));
    const reopened = within(await screen.findByRole("dialog"));
    const code = reopened.getByRole("textbox", { name: "角色编码" });
    expect(code).toHaveValue("");
    fillField(code, "admin");
    fillField(reopened.getByRole("textbox", { name: "角色名称" }), "管理员");
    await user.click(reopened.getByRole("button", { name: "确 定" }));
    expect(await reopened.findByText("请选择所属应用")).toBeVisible();
    expect(createRole).toHaveBeenCalledOnce();
  });
});
