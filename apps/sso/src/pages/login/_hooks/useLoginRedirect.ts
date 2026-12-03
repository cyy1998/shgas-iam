import { type LoginContinuation, loginContinuationQuery } from "@sso/services/login-continuation";
import { replaceBrowserLocation } from "@sso/utils/navigation";
import { useCallback } from "react";

export function useLoginRedirect(continuation: LoginContinuation | null) {
  return useCallback(() => {
    if (!continuation) return;
    const path = continuation.protocol === "oidc" ? "/oidc/resume" : "/sso/resume";
    replaceBrowserLocation(`${path}?${loginContinuationQuery(continuation)}`);
  }, [continuation]);
}
