import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { SessionStorageError } from "@backend/identity/session-kernel";
import type { UserSessionBinding } from "@backend/identity/session-kernel/core";
import { mapRetryableUnavailableError } from "@backend/platform/http/http";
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
  oidcIssuer: string;
  retryAfterSeconds: number;
}) {
  function mapError(c: Context, error: unknown) {
    if (error instanceof OidcProtocolError && error.status !== SERVICE_UNAVAILABLE)
      return new BadRequestError("登录请求无效或已失效");
    if (
      error instanceof OidcProtocolError ||
      error instanceof OidcStateUnavailableError ||
      error instanceof SessionStorageError ||
      error instanceof ClientSnapshotUnavailableError
    ) {
      c.header("Retry-After", String(deps.retryAfterSeconds));
      return new CustomError("登录服务暂时不可用", {
        code: CommonErrorCode.InternalError,
        httpStatus: SERVICE_UNAVAILABLE,
      });
    }
    return mapRetryableUnavailableError(error, { retryAfterSeconds: deps.retryAfterSeconds });
  }

  const oidc = deps.oidc.forIssuer(deps.oidcIssuer);
  function bindSession(c: Context, complete: UserSessionBinding): UserSessionBinding {
    return async (...args) => {
      try {
        await complete(...args);
      } catch (error) {
        throw mapError(c, error);
      }
    };
  }

  return {
    async inspect(c: Context) {
      const query = readContinuation(c);
      const globalSessionToken = getCookie(c, "global_session");
      try {
        if (query.protocol === "oidc") {
          const browserBinding = requireBinding(c, "oidc_interaction_binding");
          const continuation = await oidc.inspectLoginContinuation(query.oidcReturn, {
            browserBinding,
            globalSessionToken,
          });
          return {
            ...continuation,
            bindSession: bindSession(c, continuation.bindSession),
            browser: { protocol: query.protocol, continuation: query.oidcReturn, browserBinding },
          };
        }
        const browserBinding = requireBinding(c, "custom_sso_continuation");
        const { hasRoot, ...continuation } = await deps.customSso.inspectLoginContinuation({
          continuation: query.ssoReturn,
          browserBinding,
          globalSessionToken,
        });
        return {
          ...continuation,
          decision: hasRoot ? ("continue" as const) : ("login" as const),
          browser: { protocol: query.protocol, continuation: query.ssoReturn, browserBinding },
        };
      } catch (error) {
        throw mapError(c, error);
      }
    },
    async prepareOidcLogin(c: Context, handle: string) {
      const browserBinding = requireBinding(c, "oidc_interaction_binding");
      try {
        const complete = await oidc.prepareLogin(handle, browserBinding, getCookie(c, "global_session"));
        return bindSession(c, complete);
      } catch (error) {
        throw mapError(c, error);
      }
    },
  };
}
