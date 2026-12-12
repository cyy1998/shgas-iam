import { type LoginEntry, parseLoginContinuation } from "@sso/services/login-continuation";
import { useEffect, useLayoutEffect, useMemo, useSyncExternalStore } from "react";
import { createBrowserLoginEntryPort, createLoginEntryController } from "../login-entry-controller";

export function useLoginEntry(search: string) {
  const parsed = parseLoginContinuation(search);
  const protocol = parsed.kind === "ready" ? parsed.continuation.protocol : undefined;
  const handle = parsed.kind === "ready" ? parsed.continuation.handle : undefined;
  const controller = useMemo(() => {
    const entry: LoginEntry =
      protocol && handle
        ? { kind: "ready", continuation: { protocol, handle } }
        : parsed.kind === "invalid"
          ? { kind: "invalid" }
          : { kind: "unsafe" };
    return createLoginEntryController(entry, createBrowserLoginEntryPort());
  }, [parsed.kind, protocol, handle]);
  const entry = useSyncExternalStore(controller.subscribe, controller.getSnapshot);
  const submitting = useSyncExternalStore(controller.submission.subscribe, controller.submission.isSubmitting);

  useLayoutEffect(() => controller.dispose, [controller]);
  useEffect(() => controller.start(), [controller]);

  return { entry, retry: controller.retry, submission: controller.submission, submitting };
}
