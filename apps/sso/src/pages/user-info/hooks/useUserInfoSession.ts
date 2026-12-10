import { useRequestSequence } from "@sso/hooks/useRequestSequence";
import { getCurrentUserInfo } from "@sso/services/account";
import { fetchAuthenticationConfig } from "@sso/services/authentication-config";
import type { AuthConfig, UserInfo } from "@sso/types/api";
import { useCallback, useEffect, useRef, useState } from "react";

export function useUserInfoSession() {
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [userInfoStatus, setUserInfoStatus] = useState<"loading" | "success" | "error">("loading");
  const session = useRef<AbortController | null>(null);
  const userInfoRequests = useRequestSequence();

  const loadUserInfo = useCallback(async () => {
    const signal = session.current?.signal;
    if (!signal || signal.aborted) return;
    const { isCurrent } = userInfoRequests.start();
    setUserInfoStatus("loading");
    try {
      const info = await getCurrentUserInfo(signal);
      if (!isCurrent()) return;
      setUserInfo(info);
      setUserInfoStatus("success");
    } catch {
      if (isCurrent()) setUserInfoStatus("error");
    }
  }, [userInfoRequests]);

  useEffect(() => {
    const controller = new AbortController();
    session.current = controller;
    void fetchAuthenticationConfig(window.location.origin, controller.signal).then((config) => {
      if (!controller.signal.aborted) setAuthConfig(config);
    });
    void loadUserInfo();
    return () => controller.abort();
  }, [loadUserInfo]);

  return { userInfo, userInfoStatus, authConfig, loadUserInfo };
}
