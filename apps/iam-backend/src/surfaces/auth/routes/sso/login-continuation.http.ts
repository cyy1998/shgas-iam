import type { createLoginSessions } from "@backend/identity/authentication/login";
import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { SessionStorageError } from "@backend/identity/session-kernel";
import { GLOBAL_SESSION_COOKIE_NAME, mapRetryableUnavailableError } from "@backend/platform/http/http";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { createCustomSsoWechatQrContinuation } from "@backend/protocols/custom-sso/auth";
import {
  type createOidcLoginContinuation,
  OidcProtocolError,
  OidcStateUnavailableError,
} from "@backend/protocols/oidc/auth";
import { z } from "@hono/zod-openapi";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { getCookie } from "hono/cookie";

const forbiddenHandle = z.never().openapi({ type: "string", not: {} }).optional();
export const WechatQrContinuationQuery = z.discriminatedUnion("protocol", [
  z.object({ protocol: z.literal("oidc"), oidcReturn: ContinuationHandleSchema, ssoReturn: forbiddenHandle }),
  z.object({ protocol: z.literal("custom_sso"), ssoReturn: ContinuationHandleSchema, oidcReturn: forbiddenHandle }),
]);

function readContinuation(c: Context) {
  const query = c.req.queries();
  if (["protocol", "oidcReturn", "ssoReturn"].some((key) => (query[key]?.length ?? 0) > 1)) {
    throw new BadRequestError("登录请求无效");
  }
  const result = WechatQrContinuationQuery.safeParse(c.req.query());
  if (!result.success) throw new BadRequestError("登录请求无效");
  return result.data;
}

function requireBinding(c: Context, name: string) {
  const browserBinding = getCookie(c, name);
  if (!browserBinding) throw new BadRequestError("登录请求无效");
  return browserBinding;
}

export function createLoginContinuationHttp(deps: {
  customSso: ReturnType<typeof createCustomSsoWechatQrContinuation>;
  oidc: ReturnType<typeof createOidcLoginContinuation>;
  loginSessions: ReturnType<typeof createLoginSessions>;
  oidcIssuer: string;
  retryAfterSeconds: number;
}) {
  function unavailable(c: Context): never {
    c.header("Retry-After", String(deps.retryAfterSeconds));
    throw new CustomError("登录服务暂时不可用", {
      code: CommonErrorCode.InternalError,
      httpStatus: SERVICE_UNAVAILABLE,
    });
  }

  function read<T>(c: Context, result: Promise<T>) {
    return result.catch((error: unknown) => {
      if (error instanceof SessionStorageError || error instanceof ClientSnapshotUnavailableError) unavailable(c);
      throw mapRetryableUnavailableError(error, deps);
    });
  }

  const oidc = deps.oidc.forIssuer(deps.oidcIssuer);
  return {
    onError(error: Error, c: Context): never {
      if (error instanceof OidcProtocolError && error.status !== SERVICE_UNAVAILABLE)
        throw new BadRequestError("登录请求无效或已失效");
      if (error instanceof OidcProtocolError || error instanceof OidcStateUnavailableError) unavailable(c);
      throw error;
    },
    async prepareLogin(c: Context, handle?: string) {
      const token = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
      const complete = handle
        ? await read(c, oidc.prepareLogin(handle, requireBinding(c, "oidc_interaction_binding"), token))
        : undefined;
      return deps.loginSessions(token, complete).createPrincipalSession;
    },
    async inspect(c: Context) {
      const query = readContinuation(c);
      const globalSessionToken = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
      if (query.protocol === "oidc") {
        const browserBinding = requireBinding(c, "oidc_interaction_binding");
        const browser = { protocol: query.protocol, continuation: query.oidcReturn, browserBinding };
        const result = await read(
          c,
          oidc.inspectLoginContinuation(query.oidcReturn, { browserBinding, globalSessionToken }),
        );
        if (result.decision !== "login") return { browser, decision: result.decision };
        const { existingSessionToken, complete, ...continuation } = result;
        const { createClaimedPrincipalSession } = deps.loginSessions(existingSessionToken, complete);
        return { ...continuation, browser, createClaimedPrincipalSession };
      }
      const browserBinding = requireBinding(c, "custom_sso_continuation");
      const browser = { protocol: query.protocol, continuation: query.ssoReturn, browserBinding };
      const { hasRoot, existingSessionToken, ...continuation } = await read(
        c,
        deps.customSso.inspectLoginContinuation({ ...browser, globalSessionToken }),
      );
      if (hasRoot) return { browser, decision: "continue" as const };
      const { createClaimedPrincipalSession } = deps.loginSessions(existingSessionToken);
      return { ...continuation, browser, decision: "login" as const, createClaimedPrincipalSession };
    },
  };
}
