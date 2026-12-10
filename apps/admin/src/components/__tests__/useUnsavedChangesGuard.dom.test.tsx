import { useCallback, useRef, useState } from "react";
import { Link } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { render, screen, waitFor } from "~admin/test/render";
import { useUnsavedChangesGuard } from "../useUnsavedChangesGuard";

function GuardHarness({
  initialDirty = false,
  initialBusy = false,
  onDiscard,
  onClose,
}: {
  initialDirty?: boolean;
  initialBusy?: boolean;
  onDiscard?: () => void;
  onClose?: () => void;
}) {
  const [dirty, setDirty] = useState(initialDirty);
  const [busy, setBusy] = useState(initialBusy);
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
      <button type="button" onClick={() => setBusy((current) => !current)}>
        toggle busy
      </button>
      <button type="button" onClick={() => confirmDiscard(() => onClose?.())}>
        close
      </button>
      <Link to="/other">go other</Link>
    </div>
  );
}

function DynamicWhenHarness() {
  const dirtyRef = useRef(false);
  const when = useCallback(() => dirtyRef.current, []);
  useUnsavedChangesGuard({
    when,
    content: "未保存内容将丢失。",
  });

  return (
    <div>
      <button
        type="button"
        onClick={() => {
          dirtyRef.current = true;
        }}
      >
        set ref dirty
      </button>
      <button
        type="button"
        onClick={() => {
          dirtyRef.current = false;
        }}
      >
        set ref clean
      </button>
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
    const { user, router } = render(<GuardHarness initialDirty initialBusy onClose={onClose} />, {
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

  it("cancels a pending navigation if busy becomes true while the confirm dialog is open", async () => {
    const onDiscard = vi.fn();
    const { user, router } = render(<GuardHarness initialDirty onDiscard={onDiscard} />, {
      initialEntry: "/",
      path: "/",
    });

    await user.click(screen.getByRole("link", { name: "go other" }));
    expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();

    await user.click(screen.getByRole("button", { name: "toggle busy" }));
    await user.click(screen.getByRole("button", { name: "放弃修改" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(router.state.location.pathname).toBe("/");
    expect(onDiscard).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "toggle busy" }));
    await user.click(screen.getByRole("link", { name: "go other" }));
    expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();
  });

  it("destroys an imperative confirm dialog when the host unmounts", async () => {
    const onClose = vi.fn();
    const onDiscard = vi.fn();
    const { user, unmount } = render(<GuardHarness initialDirty onClose={onClose} onDiscard={onDiscard} />, {
      initialEntry: "/",
      path: "/",
    });

    await user.click(screen.getByRole("button", { name: "close" }));
    expect(await screen.findByRole("dialog", { name: "放弃未保存的修改？" })).toBeVisible();

    unmount();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(onClose).not.toHaveBeenCalled();
    expect(onDiscard).not.toHaveBeenCalled();
  });

  it("evaluates a stable functional when predicate live on beforeunload", async () => {
    const { user } = render(<DynamicWhenHarness />, {
      initialEntry: "/",
      path: "/",
    });

    const cleanEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(cleanEvent);
    expect(cleanEvent.defaultPrevented).toBe(false);

    await user.click(screen.getByRole("button", { name: "set ref dirty" }));
    const dirtyEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(dirtyEvent);
    expect(dirtyEvent.defaultPrevented).toBe(true);

    await user.click(screen.getByRole("button", { name: "set ref clean" }));
    const clearedEvent = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(clearedEvent);
    expect(clearedEvent.defaultPrevented).toBe(false);
  });
});
