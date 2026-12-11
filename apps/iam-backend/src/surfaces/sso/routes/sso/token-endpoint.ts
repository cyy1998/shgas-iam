import { getRequestId, getTraceId } from "@backend/platform/http/core/request-context";
import {
  decodeCustomSsoClientCode,
  mapRetryableUnavailableError,
  parseHttpBasicAuthHeader,
} from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  type CustomSsoExchangeFailure,
  type CustomSsoRefreshFailure,
} from "@backend/protocols/custom-sso/sso";
import { ClientCodeSchema } from "@iam/contracts-core";
import type { Context, Handler } from "hono";
import { requireClientIp } from "../client-ip";

function parseBasicClientCredentials(authorization: string | undefined) {
  const basic = authorization === undefined ? null : parseHttpBasicAuthHeader(authorization);
  if (!basic) throw new CustomSsoClientAuthError();
  const clientCode = ClientCodeSchema.safeParse(decodeCustomSsoClientCode(basic.username));
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control characters after transport decoding.
  if (!clientCode.success || /[\x00-\x1F\x7F]/u.test(clientCode.data)) {
    throw new CustomSsoClientAuthError();
  }
  return {
    clientCode: clientCode.data,
    clientSecret: basic.password,
  };
}

type TokenFailure = CustomSsoExchangeFailure | CustomSsoRefreshFailure;
type OutcomeHeader = "X-IAM-Code-Consumption" | "X-IAM-Refresh-Outcome";

export type TokenFailureReporter<Failure extends TokenFailure> = (
  failure: Failure,
  request: { requestId: string; traceId: string | null },
) => void;

function setFailureHeaders(c: Context, header: OutcomeHeader, outcome: string, effect: TokenFailure["effect"]) {
  c.header(header, outcome);
  c.header(
    "X-IAM-Client-Session-Revocation",
    effect.kind === "client_session_revoked" ? effect.revocation.status : "not_attempted",
  );
  c.header(
    "X-IAM-Token-Compensation",
    effect.kind === "none" ? "not_attempted" : effect.kind === "client_session_revoked" ? "unknown" : effect.status,
  );
}

export function createCustomSsoTokenEndpointHandler<Failure extends TokenFailure>(options: {
  retryAfterSeconds: number;
  trustProxy: boolean;
  outcomeHeader: OutcomeHeader;
  failureType: new (...args: never[]) => Failure;
  getOutcome: (failure: Failure) => string;
  reportFailure?: TokenFailureReporter<Failure>;
  execute: (
    c: Context,
    client: ReturnType<typeof parseBasicClientCredentials> & { clientIp: string },
    form: URLSearchParams,
    invalidRequest: boolean,
  ) => Promise<unknown>;
}): Handler {
  const { outcomeHeader, retryAfterSeconds, trustProxy } = options;
  const boundary = createSubjectAccessHttpAdapter();

  async function handle(c: Context) {
    try {
      const credentials = parseBasicClientCredentials(c.req.header("Authorization"));
      const clientIp = requireClientIp(c, trustProxy);
      const form = new URLSearchParams(await c.req.text());
      const invalidRequest =
        new URL(c.req.url).search !== "" ||
        c.req.header("Content-Type")?.split(";")[0]?.trim().toLowerCase() !== "application/x-www-form-urlencoded";
      const response = await options.execute(c, { ...credentials, clientIp }, form, invalidRequest);
      if (!(response instanceof Response)) throw new Error("Custom SSO delivery did not produce a response");
      return response;
    } catch (error) {
      if (error instanceof options.failureType) {
        setFailureHeaders(c, outcomeHeader, options.getOutcome(error), error.effect);
        options.reportFailure?.(error, {
          requestId: getRequestId(c) ?? c.req.header("x-request-id") ?? crypto.randomUUID(),
          traceId: getTraceId(c),
        });
        throw mapRetryableUnavailableError(error.failure, { retryAfterSeconds });
      }
      setFailureHeaders(c, outcomeHeader, "not_attempted", { kind: "none" });
      if (error instanceof CustomSsoClientAuthError) {
        c.header("WWW-Authenticate", 'Basic realm="Custom SSO"');
        throw error;
      }
      if (error instanceof CustomSsoClientAuthRateLimitedError) {
        c.header("Retry-After", String(error.retryAfterSeconds));
        throw error;
      }
      throw mapRetryableUnavailableError(error, { retryAfterSeconds });
    }
  }

  return (c) => boundary.run(c, { clearCookiesOnInvalidSession: [], retryAfterSeconds }, () => handle(c));
}
