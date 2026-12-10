import { Modal } from "antd";
import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { useBlocker } from "react-router";

export type UnsavedChangesGuardOptions = {
  when: boolean | (() => boolean);
  busy?: boolean;
  title?: string;
  content: string;
  okText?: string;
  cancelText?: string;
  onDiscard?: () => void;
};

export function useUnsavedChangesGuard({
  when,
  busy = false,
  title = "放弃未保存的修改？",
  content,
  okText = "放弃修改",
  cancelText,
  onDiscard,
}: UnsavedChangesGuardOptions) {
  const confirmationOpen = useRef(false);
  const dialogRef = useRef<ReturnType<typeof Modal.confirm>>(undefined);
  const isDirty = useCallback(() => (typeof when === "function" ? when() : when), [when]);
  const shouldBlock = useCallback(() => busy || isDirty(), [busy, isDirty]);
  const blocker = useBlocker(shouldBlock);
  const notifyDiscard = useEffectEvent(() => onDiscard?.());

  const confirmDiscard = useCallback(
    (proceed: () => void, cancel?: () => void) => {
      if (busy || confirmationOpen.current) {
        cancel?.();
        return;
      }
      if (!isDirty()) {
        proceed();
        return;
      }
      confirmationOpen.current = true;
      dialogRef.current = Modal.confirm({
        title,
        content,
        okText,
        ...(cancelText ? { cancelText } : {}),
        okType: "danger",
        onOk: () => {
          confirmationOpen.current = false;
          dialogRef.current = undefined;
          proceed();
          notifyDiscard();
        },
        onCancel: () => {
          confirmationOpen.current = false;
          dialogRef.current = undefined;
          cancel?.();
        },
      });
    },
    [busy, cancelText, content, isDirty, okText, title],
  );

  useEffect(() => {
    if (!shouldBlock()) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!shouldBlock()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [shouldBlock]);

  const onBlocked = useEffectEvent((proceed: () => void, reset: () => void) => {
    confirmDiscard(proceed, reset);
  });

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    onBlocked(blocker.proceed, blocker.reset);
    return () => {
      dialogRef.current?.destroy();
      dialogRef.current = undefined;
      confirmationOpen.current = false;
    };
  }, [blocker]);

  return { confirmDiscard };
}
