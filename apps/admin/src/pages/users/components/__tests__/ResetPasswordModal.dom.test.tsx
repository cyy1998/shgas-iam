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

it("shows confirmed session effects separately from unknown results", async () => {
  reset.mockResolvedValue({
    changed: true,
    result: "NewPassword",
    sessions: {
      userSessionsTerminated: 1,
      clientSessionsTerminated: 2,
      excluded: 1,
      failed: 0,
      unknown: 1,
    },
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
  expect(await screen.findByText(/已终止 1 个根会话、2 个应用会话/)).toBeInTheDocument();
  expect(screen.getByText(/结果未知 1 项/)).toBeInTheDocument();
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
