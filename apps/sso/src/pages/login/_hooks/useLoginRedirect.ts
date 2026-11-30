import { useSso } from "@sso/models/sso-context";
import { clientStatus } from "@sso/services/open";
import { replaceBrowserLocation } from "@sso/utils/navigation";
import { buildAuthorizeUrl } from "@sso/utils/sso";
import { getQuery } from "@sso/utils/url";
import { message } from "antd";
import { useCallback, useEffect, useState } from "react";
import { isValidOidcReturnHandle } from "../oidc-return";

export function useLoginRedirect() {
  const { authConfig, authConfigStatus, loadAuthConfig } = useSso();
  const client = getQuery("client");
  const oidcReturn = getQuery("oidcReturn") ?? "";
  const redirectUrl = getQuery("redirectUrl") ?? "";
  const state = getQuery("state") ?? undefined;
  const ssoReturn = getQuery("ssoReturn") ?? undefined;
  const fallbackClientLabel = oidcReturn ? "OIDC" : client === "iam-admin" ? "IAM Admin" : client || "SSO";
  const [resolvedClient, setResolvedClient] = useState<{
    code: string;
    label: string;
  }>();
  const clientLabel = !oidcReturn && resolvedClient?.code === client ? resolvedClient.label : fallbackClientLabel;
  const isUnsafeEntry = !client && !oidcReturn;

  useEffect(() => {
    if (!client || oidcReturn) return;

    let ignored = false;
    void clientStatus({ clientCode: client })
      .then((data) => {
        const clientName = data?.clientName?.trim();
        if (!ignored && clientName) {
          setResolvedClient({ code: client, label: clientName });
        }
      })
      .catch(() => {});

    return () => {
      ignored = true;
    };
  }, [client, oidcReturn]);

  const redirectAfterLogin = useCallback(() => {
    if (oidcReturn) {
      if (!isValidOidcReturnHandle(oidcReturn)) {
        message.error("OIDC 登录请求已失效，请返回应用重新发起登录");
        return;
      }
      replaceBrowserLocation(`/oidc/resume?oidcReturn=${encodeURIComponent(oidcReturn)}`);
      return;
    }
    if (!authConfig || !client) {
      message.error("SSO 配置未就绪，请刷新重试");
      return;
    }
    const authorizeUrl = new URL(buildAuthorizeUrl(authConfig, redirectUrl, client, state), window.location.origin);
    if (ssoReturn !== undefined) authorizeUrl.searchParams.set("ssoReturn", ssoReturn);
    replaceBrowserLocation(`${authorizeUrl.pathname}${authorizeUrl.search}${authorizeUrl.hash}`);
  }, [authConfig, client, oidcReturn, redirectUrl, state, ssoReturn]);

  return {
    client,
    oidcReturn,
    redirectUrl,
    state,
    ssoReturn,
    clientLabel,
    isUnsafeEntry,
    authConfigStatus,
    loadAuthConfig,
    isContinuationReady: Boolean(oidcReturn || (authConfig && client)),
    redirectAfterLogin,
  };
}
