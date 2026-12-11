import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import type { createRouter } from "@backend/platform/http/core/create-router";
import { getRequestId, getTraceId } from "@backend/platform/http/core/request-context";
import { mapRetryableUnavailableError, sensitiveNoStore } from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { CustomError } from "@backend/platform/runtime/errors";
import type { CustomSso, CustomSsoClientAuthRateLimiter, CustomSsoOperations } from "@backend/protocols/custom-sso/sso";
import { CustomSsoRefreshFailure, InvalidSsoClientError } from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context, Handler } from "hono";
import { requireClientIp } from "../client-ip";
import { parseBasicClientCredentials } from "./sso.handlers";
import { tokenRefresh } from "./sso.routes";
import { SsoTokenRefreshResultSchema } from "./sso.schema";

interface TokenRefreshHandlerOptions {
  custom: {
    forOperation: (operation: Parameters<CustomSsoOperations["forOperation"]>[0]) => Pick<CustomSso, "refresh">;
  };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  retryAfterSeconds: number;
  clientAuthRateLimiter: CustomSsoClientAuthRateLimiter;
  trustProxy: boolean;
  reportRefreshFailure?: (
    failure: CustomSsoRefreshFailure,
    request: { requestId: string; traceId: string | null },
  ) => void;
}

function setNotAttemptedHeaders(c: Context) {
  c.header("X-IAM-Refresh-Outcome", "not_attempted");
  c.header("X-IAM-Client-Session-Revocation", "not_attempted");
  c.header("X-IAM-Token-Compensation", "not_attempted");
}

export function createTokenRefreshHandler(deps: TokenRefreshHandlerOptions): Handler {
  const { clientAuthRateLimiter, retryAfterSeconds } = deps;
  const boundary = createSubjectAccessHttpAdapter();
  async function handleRefresh(c: Context) {
    let refreshStarted = false;
    try {
      const credentials = parseBasicClientCredentials(c.req.header("Authorization"));
      const { clientCode } = credentials;
      const ip = requireClientIp(c, deps.trustProxy);
      const status = await clientAuthRateLimiter.isBlocked(clientCode, ip);
      if (status.blocked) {
        c.header("Retry-After", String(status.retryAfterSeconds));
        setNotAttemptedHeaders(c);
        throw new CustomError("客户端认证失败次数过多，请稍后重试", {
          code: AuthErrorCode.SsoClientAuthRateLimited,
          httpStatus: HttpStatusCodes.TOO_MANY_REQUESTS,
        });
      }

      const form = new URLSearchParams(await c.req.text());
      const refreshToken = form.get("refresh_token") ?? "";
      const invalidParameters =
        new URL(c.req.url).search !== "" ||
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded" ||
        form.getAll("refresh_token").length !== 1 ||
        [...form.keys()].some((key) => key !== "refresh_token");

      refreshStarted = true;
      const response = await deps.operations
        .run((operation) =>
          deps.custom
            .forOperation(operation)
            .refresh({ ...credentials, refreshToken, invalidParameters }, async (result) => {
              const delivered = c.json(resp.ok(SsoTokenRefreshResultSchema.parse(result)), HttpStatusCodes.OK);
              await clientAuthRateLimiter.clear(clientCode, ip);
              return delivered;
            }),
        )
        .catch(async (error: unknown) => {
          if (error instanceof InvalidSsoClientError) await clientAuthRateLimiter.recordFailure(clientCode, ip);
          throw error;
        });
      if (!(response instanceof Response)) throw new Error("Custom SSO refresh delivery did not produce a response");
      return response;
    } catch (error) {
      if (error instanceof CustomSsoRefreshFailure) {
        const { effect } = error;
        c.header("X-IAM-Refresh-Outcome", error.outcome);
        c.header(
          "X-IAM-Client-Session-Revocation",
          effect.kind === "client_session_revoked" ? effect.revocation.status : "not_attempted",
        );
        c.header(
          "X-IAM-Token-Compensation",
          effect.kind === "none"
            ? "not_attempted"
            : effect.kind === "client_session_revoked"
              ? "unknown"
              : effect.status,
        );
        deps.reportRefreshFailure?.(error, {
          requestId: getRequestId(c) ?? c.req.header("x-request-id") ?? crypto.randomUUID(),
          traceId: getTraceId(c),
        });
        throw mapRetryableUnavailableError(error.failure, { retryAfterSeconds });
      }
      if (error instanceof InvalidSsoClientError) {
        c.header("WWW-Authenticate", 'Basic realm="Custom SSO"');
        setNotAttemptedHeaders(c);
        throw new CustomError(error.message, {
          code: AuthErrorCode.InvalidSsoClient,
          httpStatus: HttpStatusCodes.UNAUTHORIZED,
        });
      }
      if (!refreshStarted) setNotAttemptedHeaders(c);
      throw mapRetryableUnavailableError(error, { retryAfterSeconds });
    }
  }
  return (c) => boundary.run(c, { clearCookiesOnInvalidSession: [], retryAfterSeconds }, () => handleRefresh(c));
}

export function registerTokenRefreshRoute(
  router: ReturnType<typeof createRouter>,
  options: TokenRefreshHandlerOptions,
) {
  router.openAPIRegistry.registerPath(tokenRefresh);
  router.post(tokenRefresh.path, sensitiveNoStore, createTokenRefreshHandler(options));
}
