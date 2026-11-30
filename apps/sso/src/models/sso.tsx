import { getCurrentUserInfo } from "@sso/services/account";
import { fetchAuthenticationConfig } from "@sso/services/authentication-config";
import type { AuthConfig, UserInfo } from "@sso/types/api";
import { type ReactNode, useCallback, useEffect, useState } from "react";
import { SsoContext } from "./sso-context";

function useSsoModel() {
  const [authConfig, setAuthConfig] = useState<AuthConfig | null>(null);
  const [authConfigStatus, setAuthConfigStatus] = useState<"loading" | "success" | "error">("loading");
  const [userInfo, setUserInfo] = useState<UserInfo | null>(null);
  const [userInfoStatus, setUserInfoStatus] = useState<"idle" | "loading" | "success" | "error">("idle");

  const loadAuthConfig = useCallback(async () => {
    setAuthConfigStatus("loading");
    const cfg = await fetchAuthenticationConfig();
    setAuthConfig(cfg);
    setAuthConfigStatus(cfg ? "success" : "error");
  }, []);

  const loadUserInfo = useCallback(async () => {
    setUserInfoStatus("loading");
    try {
      const info = await getCurrentUserInfo();
      setUserInfo(info);
      setUserInfoStatus("success");
    } catch {
      setUserInfoStatus("error");
    }
  }, []);

  useEffect(() => {
    void loadAuthConfig();
  }, [loadAuthConfig]);

  return {
    authConfig,
    authConfigStatus,
    userInfo,
    userInfoStatus,
    setUserInfo,
    loadAuthConfig,
    loadUserInfo,
  };
}

export type SsoState = ReturnType<typeof useSsoModel>;

export function SsoProvider({ children }: { children: ReactNode }) {
  const model = useSsoModel();
  return <SsoContext value={model}>{children}</SsoContext>;
}
