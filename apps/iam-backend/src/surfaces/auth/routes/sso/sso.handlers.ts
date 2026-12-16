import type { LoginWithOaUseCase, LoginWithWechatUseCase } from "@backend/identity/authentication/login";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import {
  buildGlobalSessionCookieOptions,
  GLOBAL_SESSION_COOKIE_NAME,
  mapRetryableUnavailableError,
} from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { getCookie, setCookie } from "hono/cookie";
import type { SsoRouteHandler } from "./sso.type";

const subjectAccessHttp = createSubjectAccessHttpAdapter();

type TrustedResumeInput = { client: string; redirectUrl: string; state?: string; rootToken: string };

export interface CreateRootSsoHandlersDeps {
  trustedResume: { issue(input: TrustedResumeInput): Promise<string> };
  retryAfterSeconds: number;
  authentication: { loginWithOa: LoginWithOaUseCase; loginWithWechat: LoginWithWechatUseCase };
  config: { readSessionTtls: () => Promise<{ userSessionTtlSeconds: number }>; cookieSecure: boolean };
}

export function createRootSsoHandlers(deps: CreateRootSsoHandlersDeps) {
  async function buildAuthorizeResumeUrl(input: TrustedResumeInput) {
    let resumeHandle: string;
    try {
      resumeHandle = await deps.trustedResume.issue(input);
    } catch (error) {
      throw mapRetryableUnavailableError(error, { retryAfterSeconds: deps.retryAfterSeconds });
    }
    const searchParams = new URLSearchParams({ client: input.client, redirectUrl: input.redirectUrl, resumeHandle });
    if (input.state !== undefined) searchParams.set("state", input.state);
    return `/sso/authorize?${searchParams}`;
  }

  const loginOA: SsoRouteHandler<"loginOA"> = async (c) => {
    const { clientCode } = c.req.valid("param");
    const { loginid, ts, token, redirectUrl, client, state } = c.req.valid("query");
    const globalSessionCookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const sessionId = globalSessionCookie ?? c.req.header("Authorization");
    const data = await subjectAccessHttp.run(
      c,
      { clearCookiesOnInvalidSession: [] },
      async () =>
        await deps.authentication.loginWithOa.execute(
          {
            clientCode,
            loginId: loginid,
            timestamp: ts,
            token,
            currentSessionToken: sessionId,
          },
          { requestContext: getAuditRequestContext(c, "auth-api") },
        ),
    );
    if (data.kind === "authenticated" || globalSessionCookie === undefined) {
      setCookie(
        c,
        GLOBAL_SESSION_COOKIE_NAME,
        data.token,
        buildGlobalSessionCookieOptions(
          data.remainingSeconds ?? (await deps.config.readSessionTtls()).userSessionTtlSeconds,
          deps.config.cookieSecure,
        ),
      );
    }
    return c.redirect(await buildAuthorizeResumeUrl({ client, redirectUrl, state, rootToken: data.token }));
  };

  const loginWX: SsoRouteHandler<"loginWX"> = async (c) => {
    const { code, redirectUrl, client, state } = c.req.valid("query");
    const data = await deps.authentication.loginWithWechat.execute(
      { code },
      { requestContext: getAuditRequestContext(c, "auth-api") },
    );
    setCookie(
      c,
      GLOBAL_SESSION_COOKIE_NAME,
      data.token,
      buildGlobalSessionCookieOptions(
        data.remainingSeconds ?? (await deps.config.readSessionTtls()).userSessionTtlSeconds,
        deps.config.cookieSecure,
      ),
    );
    return c.redirect(await buildAuthorizeResumeUrl({ client, redirectUrl, state, rootToken: data.token }));
  };

  return { loginOA, loginWX };
}
