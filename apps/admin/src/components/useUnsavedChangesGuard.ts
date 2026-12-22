import { Modal, type ModalFuncProps } from "antd";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef } from "react";
import { useBlocker } from "react-router";

export type UnsavedChangesGuardOptions = {
  when: boolean | (() => boolean);
  busy?: boolean;
  title?: string;
  content: string;
  okText?: string;
  cancelText?: string;
  focusable?: ModalFuncProps["focusable"];
  onDiscard?: () => void;
};

type ConfirmDialog = ReturnType<typeof Modal.confirm>;

export function useUnsavedChangesGuard({
  when,
  busy = false,
  title = "放弃未保存的修改？",
  content,
  okText = "放弃修改",
  cancelText,
  focusable,
  onDiscard,
}: UnsavedChangesGuardOptions) {
  const activeRef = useRef(true);
  const busyRef = useRef(busy);
  const confirmationOpen = useRef(false);
  const dialogRef = useRef<ConfirmDialog>(undefined);
  const hasDynamicWhen = typeof when === "function";
  const isDirty = useCallback(() => (typeof when === "function" ? when() : when), [when]);
  const shouldBlock = useCallback(() => busy || isDirty(), [busy, isDirty]);
  const blocker = useBlocker(shouldBlock);
  const notifyDiscard = useEffectEvent(() => onDiscard?.());

  useLayoutEffect(() => {
    busyRef.current = busy;
  }, [busy]);

  const destroyDialog = useCallback(() => {
    dialogRef.current?.destroy();
    dialogRef.current = undefined;
    confirmationOpen.current = false;
  }, []);

  useEffect(() => {
    activeRef.current = true;
    return () => {
      activeRef.current = false;
      destroyDialog();
    };
  }, [destroyDialog]);

  const openConfirmDiscard = useCallback(
    (proceed: () => void, cancel?: () => void): ConfirmDialog | undefined => {
      if (busyRef.current || confirmationOpen.current) {
        cancel?.();
        return undefined;
      }
      if (!isDirty()) {
        proceed();
        return undefined;
      }
      confirmationOpen.current = true;
      const dialog = Modal.confirm({
        title,
        content,
        okText,
        ...(cancelText ? { cancelText } : {}),
        okType: "danger",
        focusable,
        onOk: () => {
          if (dialogRef.current !== dialog) return;
          confirmationOpen.current = false;
          dialogRef.current = undefined;
          if (!activeRef.current || busyRef.current) {
            cancel?.();
            return;
          }
          proceed();
          notifyDiscard();
        },
        onCancel: () => {
          if (dialogRef.current !== dialog) return;
          confirmationOpen.current = false;
          dialogRef.current = undefined;
          if (!activeRef.current) return;
          cancel?.();
        },
      });
      dialogRef.current = dialog;
      return dialog;
    },
    [cancelText, content, focusable, isDirty, okText, title],
  );

  const confirmDiscard = useCallback(
    (proceed: () => void, cancel?: () => void) => {
      openConfirmDiscard(proceed, cancel);
    },
    [openConfirmDiscard],
  );

  useEffect(() => {
    if (!hasDynamicWhen && !shouldBlock()) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!shouldBlock()) return;
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => window.removeEventListener("beforeunload", beforeUnload);
  }, [hasDynamicWhen, shouldBlock]);

  const onBlocked = useEffectEvent((proceed: () => void, reset: () => void) => openConfirmDiscard(proceed, reset));

  useEffect(() => {
    if (blocker.state !== "blocked") return;
    const dialog = onBlocked(blocker.proceed, blocker.reset);
    if (!dialog) return;
    return () => {
      if (dialogRef.current !== dialog) return;
      destroyDialog();
    };
  }, [blocker, destroyDialog]);

  return { confirmDiscard };
}
