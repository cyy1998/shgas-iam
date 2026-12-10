import { useUnsavedChangesGuard } from "@admin/components/useUnsavedChangesGuard";
import { type RefObject, useCallback, useState } from "react";

export function useClientSectionDraft(ignoreDraft?: RefObject<boolean>) {
  const [dirty, setDirty] = useState(false);
  const [discardRevision, setDiscardRevision] = useState(0);
  const shouldBlock = useCallback(() => dirty && !ignoreDraft?.current, [dirty, ignoreDraft]);

  useUnsavedChangesGuard({
    when: shouldBlock,
    content: "当前分区的修改不会自动保存或保留草稿。",
    onDiscard: () => {
      setDirty(false);
      setDiscardRevision((current) => current + 1);
    },
  });

  return { setDirty, discardRevision };
}
