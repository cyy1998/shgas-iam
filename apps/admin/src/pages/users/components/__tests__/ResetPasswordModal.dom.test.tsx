import { confirmResetPassword } from "@admin/pages/users/components/ResetPasswordModal";
import userEvent from "@testing-library/user-event";
import { Modal, message } from "antd";
import { afterEach, expect, it, vi } from "vitest";
import { act, screen } from "~admin/test/render";

const reset = vi.hoisted(() => vi.fn());
vi.mock("@admin/services/user", () => ({ resetUserPassword: reset }));
afterEach(() => {
  Modal.destroyAll();
  message.destroy();
  vi.restoreAllMocks();
});

it("confirms session invalidation with the new password", async () => {
  reset.mockResolvedValue({
    changed: true,
    result: "NewPassword",
  });
  await act(async () => {
    confirmResetPassword({
      username: "admin",
      onSuccess: async () => {},
    });
  });
  const user = userEvent.setup({ delay: null });
  await user.click(await screen.findByRole("button", { name: /^重\s*置$/ }));
  expect(await screen.findByText("NewPassword")).toBeInTheDocument();
  expect(screen.getByText("原有 IAM 会话已失效。重置本人密码时，仅保留当前管理会话。")).toBeVisible();
  expect(reset).toHaveBeenCalledTimes(1);
});

it("reports a clipboard failure and only confirms after a successful copy", async () => {
  const password = "Generated-Password";
  reset.mockResolvedValue({ changed: true, result: password });
  const user = userEvent.setup({ delay: null });
  vi.spyOn(navigator.clipboard, "writeText").mockRejectedValueOnce(new Error("Clipboard access denied"));
  await act(async () => {
    confirmResetPassword({ username: "admin", onSuccess: async () => {} });
  });
  await user.click(await screen.findByRole("button", { name: /^重\s*置$/ }));

  await user.click(await screen.findByRole("button", { name: "复制密码" }));
  expect(await screen.findByText("复制失败，请手动选中密码复制")).toBeVisible();
  expect(screen.getByText(password)).toBeVisible();
  expect(screen.queryByRole("button", { name: "已复制" })).not.toBeInTheDocument();

  await user.click(screen.getByRole("button", { name: "复制密码" }));
  expect(await screen.findByRole("button", { name: "已复制" })).toBeVisible();
  expect(await navigator.clipboard.readText()).toBe(password);
});
