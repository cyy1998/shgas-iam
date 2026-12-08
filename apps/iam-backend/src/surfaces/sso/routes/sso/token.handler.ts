import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { getAuditRequestContext } from "@backend/platform/http/audit-request-context";
import { getRequestId, getTraceId } from "@backend/platform/http/core/request-context";
import { mapRetryableUnavailableError } from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { CustomError } from "@backend/platform/runtime/errors";
import type { CustomSso, CustomSsoClientAuthRateLimiter, CustomSsoOperations } from "@backend/protocols/custom-sso/sso";
import { CustomSsoExchangeFailure, InvalidSsoClientError } from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context, Handler } from "hono";
import { requireClientIp } from "../client-ip";
import { parseBasicClientCredentials } from "./sso.handlers";
import { SsoTokenResultSchema } from "./sso.schema";

export function createTokenHandler(deps: {
  custom: {
    forOperation: (operation: Parameters<CustomSsoOperations["forOperation"]>[0]) => Pick<CustomSso, "exchange">;
  };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  retryAfterSeconds: number;
  clientAuthRateLimiter: CustomSsoClientAuthRateLimiter;
  trustProxy: boolean;
  reportExchangeFailure?: (
    failure: CustomSsoExchangeFailure,
    request: { requestId: string; traceId: string | null },
  ) => void;
}): Handler {
  const { clientAuthRateLimiter, retryAfterSeconds } = deps;
  const boundary = createSubjectAccessHttpAdapter();
  async function handleToken(c: Context) {
    const credentials = parseBasicClientCredentials(c.req.header("Authorization"));
    const { clientCode } = credentials;
    try {
      const ip = requireClientIp(c, deps.trustProxy);
      const status = await clientAuthRateLimiter.isBlocked(clientCode, ip);
      if (status.blocked) {
        c.header("Retry-After", String(status.retryAfterSeconds));
        throw new CustomError("客户端认证失败次数过多，请稍后重试", {
          code: AuthErrorCode.SsoClientAuthRateLimited,
          httpStatus: HttpStatusCodes.TOO_MANY_REQUESTS,
        });
      }

      const form = new URLSearchParams(await c.req.text());
      const code = form.get("code") ?? "";
      const invalidParameters =
        new URL(c.req.url).search !== "" ||
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded" ||
        form.getAll("code").length !== 1 ||
        form.getAll("redirect_uri").length !== 1 ||
        form.getAll("code_verifier").length > 1 ||
        [...form.keys()].some((key) => key !== "code" && key !== "redirect_uri" && key !== "code_verifier");
      const response = await deps.operations
        .run((operation) =>
          deps.custom.forOperation(operation).exchange(
            {
              ...credentials,
              code,
              redirectUri: form.get("redirect_uri"),
              codeVerifier: form.get("code_verifier") ?? undefined,
              requestContext: getAuditRequestContext(c, "sso-api"),
              invalidParameters,
            },
            async (result) => {
              const delivered = c.json(resp.ok(SsoTokenResultSchema.parse(result)), HttpStatusCodes.OK);
              await clientAuthRateLimiter.clear(clientCode, ip);
              return delivered;
            },
          ),
        )
        .catch(async (error: unknown) => {
          if (error instanceof CustomSsoExchangeFailure) {
            deps.reportExchangeFailure?.(error, {
              requestId: getRequestId(c) ?? c.req.header("x-request-id") ?? crypto.randomUUID(),
              traceId: getTraceId(c),
            });
            const { effect } = error;
            c.header("X-IAM-Code-Consumption", error.consumption);
            c.header(
              "X-IAM-Client-Session-Revocation",
              effect.kind === "client_session_revoked" ? effect.revocation.status : "not_attempted",
            );
            switch (effect.kind) {
              case "none":
                c.header("X-IAM-Token-Compensation", "not_attempted");
                break;
              case "client_session_revoked":
                c.header("X-IAM-Token-Compensation", "unknown");
                break;
              case "token_compensated":
              case "replay_token_revoked":
                c.header("X-IAM-Token-Compensation", effect.status);
                break;
            }
            throw error.failure;
          }
          if (error instanceof InvalidSsoClientError) await clientAuthRateLimiter.recordFailure(clientCode, ip);
          throw error;
        });
      if (!(response instanceof Response)) throw new Error("Custom SSO delivery did not produce a response");
      return response;
    } catch (error) {
      throw mapRetryableUnavailableError(error, { retryAfterSeconds });
    }
  }
  return (c) => boundary.run(c, { clearCookiesOnInvalidSession: [], retryAfterSeconds }, () => handleToken(c));
}
