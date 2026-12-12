import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { ClientCodeSchema } from "@iam/contracts-core";
import type { Context, Next } from "hono";
import { getCookie } from "hono/cookie";
import { customSsoLocalSessionCookieName, decodeCustomSsoClientCode } from "../http/custom-sso-transport";
import { GLOBAL_SESSION_COOKIE_NAME } from "../http/session-cookie";
import { createSubjectAccessHttpAdapter } from "../http/subject-access";
import type { AuthenticatedSubjectVariables } from "../types/lib";

const subjectAccessHttp = createSubjectAccessHttpAdapter();

export interface PublicAuthenticationDeps {
  authenticate: (token: string, clientCode: string) => Promise<AuthenticatedSubjectVariables>;
  shouldPreserveSessionCookie: (error: AuthzUnauthorizedError, clientCode: string) => boolean;
  retryAfterSeconds: number;
  cookieSecure?: boolean;
}

export function createPublicAuthenticationHandler(deps: PublicAuthenticationDeps) {
  return async function publicAuthenticationHandler(c: Context, next: Next) {
    const encodedClientCode = c.req.header("Client");
    const clientCodeResult = ClientCodeSchema.safeParse(
      encodedClientCode === undefined ? null : decodeCustomSsoClientCode(encodedClientCode),
    );
    if (!clientCodeResult.success) throw new BadRequestError("非法请求");
    const clientCode = clientCodeResult.data;

    const sessionCookieName =
      clientCode === "iam" ? GLOBAL_SESSION_COOKIE_NAME : customSsoLocalSessionCookieName(clientCode);
    const sessionCookie = getCookie(c, sessionCookieName);
    const token = sessionCookie ?? c.req.header("Authorization");
    if (token === undefined) throw new AuthzUnauthorizedError("未登录");
    const sourceCookies = sessionCookie === undefined ? [] : [sessionCookieName];

    const authentication = await subjectAccessHttp.runPublicSession(
      c,
      {
        sourceCookies,
        cookieSecure: deps.cookieSecure,
        retryAfterSeconds: deps.retryAfterSeconds,
        shouldPreserveCookie: (error) => deps.shouldPreserveSessionCookie(error, clientCode),
      },
      () => deps.authenticate(token, clientCode),
    );
    c.set("subjectIdentifier", authentication.subjectIdentifier);
    c.set("authenticatedClientCode", authentication.authenticatedClientCode);
    await next();
  };
}
