import type { createLoginSessions } from "@backend/identity/authentication/login";
import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { SessionStorageError } from "@backend/identity/session-kernel";
import { GLOBAL_SESSION_COOKIE_NAME, mapRetryableUnavailableError } from "@backend/platform/http/http";
import { BadRequestError, CustomError } from "@backend/platform/runtime/errors";
import type { createCustomSsoLoginContinuation } from "@backend/protocols/custom-sso/auth";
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
  customSso: ReturnType<typeof createCustomSsoLoginContinuation>;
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
  function resolve(c: Context, input: { oidcReturn?: string; ssoReturn?: string }) {
    if (input.oidcReturn && input.ssoReturn) throw new BadRequestError("登录请求无效");
    if (input.oidcReturn)
      return {
        login: oidc,
        continuation: input.oidcReturn,
        browserBinding: requireBinding(c, "oidc_interaction_binding"),
      };
    if (input.ssoReturn)
      return {
        login: deps.customSso,
        continuation: input.ssoReturn,
        browserBinding: requireBinding(c, "custom_sso_continuation"),
      };
    throw new BadRequestError("登录请求无效");
  }
  return {
    onError(error: Error, c: Context): never {
      if (error instanceof OidcProtocolError && error.status !== SERVICE_UNAVAILABLE)
        throw new BadRequestError("登录请求无效或已失效");
      if (error instanceof OidcProtocolError || error instanceof OidcStateUnavailableError) unavailable(c);
      throw mapRetryableUnavailableError(error, deps);
    },
    async prepareLogin(c: Context, input: { oidcReturn?: string; ssoReturn?: string }) {
      const token = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
      if (!input.oidcReturn && !input.ssoReturn) return deps.loginSessions(token).createPrincipalSession;
      const { login, continuation, browserBinding } = resolve(c, input);
      const complete = await read(c, login.prepareLogin(continuation, browserBinding, token));
      return deps.loginSessions(token, complete).createPrincipalSession;
    },
    async inspect(c: Context) {
      const query = readContinuation(c);
      const { login, continuation, browserBinding } = resolve(c, query);
      const browser = { protocol: query.protocol, continuation, browserBinding };
      const result = await read(
        c,
        login.inspectLoginContinuation(continuation, {
          browserBinding,
          globalSessionToken: getCookie(c, GLOBAL_SESSION_COOKIE_NAME),
        }),
      );
      if (result.decision !== "login") return { browser, decision: result.decision };
      const { existingSessionToken, complete, ...details } = result;
      const { createClaimedPrincipalSession } = deps.loginSessions(existingSessionToken, complete);
      return { ...details, browser, createClaimedPrincipalSession };
    },
  };
}
