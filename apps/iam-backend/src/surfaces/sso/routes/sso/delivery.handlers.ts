import {
  customSsoLocalSessionCookieName,
  decodeCustomSsoClientCode,
  expireSessionCookies,
  GLOBAL_SESSION_COOKIE_NAME,
  mapRetryableUnavailableError,
} from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { CustomSsoRequestMismatchError, shouldPreserveCustomSsoSessionCookie } from "@backend/protocols/custom-sso/sso";
import { ClientCodeSchema } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";
import type { CustomSsoSubjectProjectionDto } from "./custom-sso-subject.schema";
import type { SsoRouteHandler } from "./sso.type";

const subjectAccessHttp = createSubjectAccessHttpAdapter();

function readClientCode(c: Context) {
  const encodedClientCode = c.req.header("Client");
  return ClientCodeSchema.safeParse(
    encodedClientCode === undefined ? null : decodeCustomSsoClientCode(encodedClientCode),
  ).data;
}

function readSessionCredentials(c: Context, cookieName: string) {
  const cookie = getCookie(c, cookieName);
  return {
    token: cookie ?? c.req.header("Authorization"),
    sourceCookies: cookie === undefined ? [] : [cookieName],
  };
}

export function createDeliveryHandlers(deps: {
  authorizeLocalSession: (token: string, clientCode: string) => Promise<string>;
  resolveUserInfo: (token: string, clientCode: string) => Promise<CustomSsoSubjectProjectionDto>;
  cookieSecure: boolean;
  retryAfterSeconds: number;
}) {
  async function deliver<T>(
    c: Context,
    sourceCookies: readonly string[],
    resolve: () => Promise<T>,
    shouldPreserveCookie: (error: AuthzUnauthorizedError) => boolean,
  ) {
    try {
      return await subjectAccessHttp.run(
        c,
        {
          clearCookiesOnInvalidSession: sourceCookies,
          cookieSecure: deps.cookieSecure,
          retryAfterSeconds: deps.retryAfterSeconds,
        },
        resolve,
      );
    } catch (error) {
      if (error instanceof AuthzUnauthorizedError && sourceCookies.length > 0 && !shouldPreserveCookie(error)) {
        expireSessionCookies(c, sourceCookies, { secure: deps.cookieSecure });
      }
      throw mapRetryableUnavailableError(error, { retryAfterSeconds: deps.retryAfterSeconds });
    }
  }

  const authz: SsoRouteHandler<"authz"> = async (c) => {
    const clientCode = readClientCode(c);
    if (!c.req.header("X-Forwarded-Uri") || clientCode === undefined) {
      throw new AuthzUnauthorizedError("非法访问");
    }
    const { token, sourceCookies } = readSessionCredentials(c, customSsoLocalSessionCookieName(clientCode));
    if (!token) throw new AuthzUnauthorizedError("未登录");

    const data = await deliver(
      c,
      sourceCookies,
      () => deps.authorizeLocalSession(token, clientCode),
      (error) => error instanceof CustomSsoRequestMismatchError,
    );
    c.header("X-User-Info", data);
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  const userInfo: SsoRouteHandler<"userInfo"> = async (c) => {
    const clientCode = readClientCode(c);
    if (clientCode === undefined) throw new BadRequestError("非法请求");
    const cookieName = clientCode === "iam" ? GLOBAL_SESSION_COOKIE_NAME : customSsoLocalSessionCookieName(clientCode);
    const { token, sourceCookies } = readSessionCredentials(c, cookieName);
    if (token === undefined) throw new AuthzUnauthorizedError("未登录");

    const data = await deliver(
      c,
      sourceCookies,
      () => deps.resolveUserInfo(token, clientCode),
      (error) => shouldPreserveCustomSsoSessionCookie(error, clientCode),
    );
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  return { authz, userInfo };
}
