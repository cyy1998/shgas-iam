import { credentialConfirmation } from "@admin/components/credentialConfirmation";
import { useUnsavedChangesGuard } from "@admin/components/useUnsavedChangesGuard";
import { type RefObject, useCallback, useState } from "react";

export function useClientSectionDraft(ignoreDraft?: RefObject<boolean>) {
  const [dirty, setDirty] = useState(false);
  const [secretPending, setSecretPending] = useState(false);
  const [discardRevision, setDiscardRevision] = useState(0);
  const shouldBlock = useCallback(
    () => (dirty || secretPending) && !ignoreDraft?.current,
    [dirty, secretPending, ignoreDraft],
  );

  useUnsavedChangesGuard({
    when: shouldBlock,
    ...(secretPending ? credentialConfirmation : {}),
    content: secretPending
      ? credentialConfirmation.content + (dirty ? "离开还会放弃未保存的修改。" : "")
      : "当前分区的修改不会自动保存或保留草稿。",
    onDiscard: () => {
      setDirty(false);
      setSecretPending(false);
      setDiscardRevision((current) => current + 1);
    },
  });

  return { setDirty, setSecretPending, discardRevision };
}
