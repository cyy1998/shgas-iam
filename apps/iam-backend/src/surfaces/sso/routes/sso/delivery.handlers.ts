import {
  customSsoLocalSessionCookieName,
  decodeCustomSsoClientCode,
  expireSessionCookies,
  mapRetryableUnavailableError,
} from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CustomSsoRequestMismatchError } from "@backend/protocols/custom-sso/sso";
import { ClientCodeSchema } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import { getCookie } from "hono/cookie";
import type { CustomSsoSubjectProjectionDto } from "./custom-sso-subject.schema";
import type { DeliveryRouteHandler } from "./sso.type";

const subjectAccessHttp = createSubjectAccessHttpAdapter();
export function createLocalSessionAuthzHandler(deps: {
  authorizeLocalSession: (token: string, clientCode: string) => Promise<string>;
  cookieSecure: boolean;
  retryAfterSeconds: number;
}) {
  const authz: DeliveryRouteHandler<"authz"> = async (c) => {
    const encodedClientCode = c.req.header("Client");
    const clientCodeResult = ClientCodeSchema.safeParse(
      encodedClientCode === undefined ? null : decodeCustomSsoClientCode(encodedClientCode),
    );
    if (!c.req.header("X-Forwarded-Uri") || !clientCodeResult.success) {
      throw new AuthzUnauthorizedError("非法访问");
    }
    const clientCode = clientCodeResult.data;
    const localSessionCookieName = customSsoLocalSessionCookieName(clientCode);
    const localSessionCookie = getCookie(c, localSessionCookieName);
    const sessionId = localSessionCookie ?? c.req.header("Authorization");
    if (!sessionId) {
      throw new AuthzUnauthorizedError("未登录");
    }
    let data: Awaited<ReturnType<typeof deps.authorizeLocalSession>>;
    try {
      data = await subjectAccessHttp.run(
        c,
        {
          clearCookiesOnInvalidSession: localSessionCookie === undefined ? [] : [localSessionCookieName],
          cookieSecure: deps.cookieSecure,
        },
        async () => {
          try {
            return await deps.authorizeLocalSession(sessionId, clientCode);
          } catch (error) {
            throw mapRetryableUnavailableError(error, {
              retryAfterSeconds: deps.retryAfterSeconds,
            });
          }
        },
      );
    } catch (error) {
      if (
        error instanceof AuthzUnauthorizedError &&
        !(error instanceof CustomSsoRequestMismatchError) &&
        localSessionCookie !== undefined
      ) {
        expireSessionCookies(c, [localSessionCookieName], { secure: deps.cookieSecure });
      }
      throw error;
    }
    c.header("X-User-Info", data);
    return c.json(resp.ok(data), HttpStatusCodes.OK);
  };

  return authz;
}

export function createSubjectDeliveryHandler(deps: {
  resolveUserInfoForRequest: (request: object) => Promise<CustomSsoSubjectProjectionDto>;
  retryAfterSeconds: number;
}) {
  const userInfo: DeliveryRouteHandler<"userInfo"> = async (c) => {
    try {
      const data = await deps.resolveUserInfoForRequest(c);
      return c.json(resp.ok(data), HttpStatusCodes.OK);
    } catch (error) {
      throw mapRetryableUnavailableError(error, {
        retryAfterSeconds: deps.retryAfterSeconds,
      });
    }
  };

  return userInfo;
}
