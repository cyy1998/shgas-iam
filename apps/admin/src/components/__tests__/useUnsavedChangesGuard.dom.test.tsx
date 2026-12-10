import { useState } from "react";
import { Link } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "~admin/test/render";
import { useUnsavedChangesGuard } from "../useUnsavedChangesGuard";

function GuardHarness({
  initialDirty = false,
  busy = false,
  onDiscard,
  onClose,
}: {
  initialDirty?: boolean;
  busy?: boolean;
  onDiscard?: () => void;
  onClose?: () => void;
}) {
  const [dirty, setDirty] = useState(initialDirty);
  const { confirmDiscard } = useUnsavedChangesGuard({
    when: dirty,
    busy,
    content: "未保存内容将丢失。",
    cancelText: "继续编辑",
    onDiscard: () => {
      setDirty(false);
      onDiscard?.();
    },
  });

  return (
    <div>
      <span>{dirty ? "dirty" : "clean"}</span>
      <button type="button" onClick={() => setDirty(true)}>
        mark dirty
      </button>
      <button type="button" onClick={() => confirmDiscard(() => onClose?.())}>
        close
      </button>
      <Link to="/other">go other</Link>
    </div>
  );
}

describe("useUnsavedChangesGuard", () => {
  it("blocks route navigation and beforeunload while dirty and proceeds on confirmation", async () => {
    const onDiscard = vi.fn();
    const { user, router } = render(<GuardHarness initialDirty onDiscard={onDiscard} />, {
      initialEntry: "/",
      path: "/",
    });

    const unloadEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(unloadEvent);
    expect(unloadEvent.defaultPrevented).toBe(true);

    await user.click(screen.getByRole("link", { name: "go other" }));
    expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "继续编辑" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(router.state.location.pathname).toBe("/");

    await user.click(screen.getByRole("link", { name: "go other" }));
    expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(router.state.location.pathname).toBe("/other"));
    expect(onDiscard).toHaveBeenCalledTimes(1);
  });

  it("blocks imperative close and navigation while busy without opening a dialog", async () => {
    const onClose = vi.fn();
    const { user, router } = render(<GuardHarness initialDirty busy onClose={onClose} />, {
      initialEntry: "/",
      path: "/",
    });

    await user.click(screen.getByRole("button", { name: "close" }));
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();

    await user.click(screen.getByRole("link", { name: "go other" }));
    expect(router.state.location.pathname).toBe("/");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
