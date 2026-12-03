import type { AuthCapabilities } from "@iam/contracts";
import { fetchAuthCapabilities } from "@sso/services/auth-capabilities";
import { useEffect, useState } from "react";

const disabledCapabilities: AuthCapabilities = { wechatQrEnabled: false };

export function useAuthCapabilities({ isUnsafeEntry }: { isUnsafeEntry: boolean }): AuthCapabilities {
  const [capabilities, setCapabilities] = useState(disabledCapabilities);

  useEffect(() => {
    if (isUnsafeEntry) {
      setCapabilities(disabledCapabilities);
      return;
    }
    const abortController = new AbortController();
    void fetchAuthCapabilities(abortController.signal).then((result) => {
      if (!abortController.signal.aborted) setCapabilities(result);
    });
    return () => abortController.abort();
  }, [isUnsafeEntry]);

  return capabilities;
}
