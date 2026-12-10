import type { AuthCapabilities } from "@iam/contracts-auth";
import { fetchAuthCapabilities } from "@sso/services/auth-capabilities";
import { useEffect, useState } from "react";

const disabledCapabilities: AuthCapabilities = { wechatQrEnabled: false };

export function useAuthCapabilities(hasContinuation: boolean): AuthCapabilities {
  const [capabilities, setCapabilities] = useState(disabledCapabilities);

  useEffect(() => {
    if (!hasContinuation) {
      setCapabilities(disabledCapabilities);
      return;
    }
    const abortController = new AbortController();
    void fetchAuthCapabilities(abortController.signal).then((result) => {
      if (!abortController.signal.aborted) setCapabilities(result);
    });
    return () => abortController.abort();
  }, [hasContinuation]);

  return capabilities;
}
