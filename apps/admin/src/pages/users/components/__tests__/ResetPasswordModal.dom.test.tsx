import { confirmResetPassword } from "@admin/pages/users/components/ResetPasswordModal";
import userEvent from "@testing-library/user-event";
import { Modal, message } from "antd";
import { afterEach, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "~admin/test/render";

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
  expect(screen.getByText(/只显示一次/)).toBeVisible();
  const beforeUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(true);
  expect(screen.getByText("原有 IAM 会话已失效。重置本人密码时，仅保留当前管理会话。")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /^关\s*闭$/ }));
  await user.click(await screen.findByRole("button", { name: "返回复制" }));
  expect(screen.getByText("NewPassword")).toBeVisible();
  await user.click(screen.getByRole("button", { name: /^关\s*闭$/ }));
  await user.click(await screen.findByRole("button", { name: "已手动保存，继续" }));
  await waitFor(() => expect(screen.queryByText("NewPassword")).not.toBeInTheDocument());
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
  const feedback = screen.getByRole("status", { name: "复制结果" });
  expect(feedback).toHaveTextContent("复制失败，请手动选中密码复制");
  expect(screen.getByText(password)).toBeVisible();
  expect(screen.queryByRole("button", { name: "已复制" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: /^关\s*闭$/ }));
  await user.click(await screen.findByRole("button", { name: "返回复制" }));

  await user.click(screen.getByRole("button", { name: "复制密码" }));
  expect(await screen.findByRole("button", { name: "已复制" })).toBeVisible();
  expect(feedback).toHaveTextContent("已复制到剪贴板");
  expect(await navigator.clipboard.readText()).toBe(password);
  const beforeUnload = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(beforeUnload);
  expect(beforeUnload.defaultPrevented).toBe(false);
  await user.click(screen.getByRole("button", { name: /^关\s*闭$/ }));
  await waitFor(() => expect(screen.queryByText(password)).not.toBeInTheDocument());
});
