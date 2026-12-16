import type { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { getRequestId, getTraceId } from "@backend/platform/http/core/request-context";
import {
  expireSessionCookies,
  GLOBAL_SESSION_COOKIE_NAME,
  mapRetryableUnavailableError,
} from "@backend/platform/http/http";
import { createSubjectAccessHttpAdapter } from "@backend/platform/http/http/subject-access";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { CustomSsoAuthorization } from "@backend/protocols/custom-sso/sso";
import { buildApplicationAccessDeniedPath } from "@iam/contracts-auth";
import { appendNavigationParameters } from "@iam/contracts-core";
import * as resp from "@iam/contracts-core/http";
import { HttpStatusCodes } from "@iam/contracts-core/http";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { SsoRouteHandler } from "./sso.type";

type Authorization = ReturnType<CustomSsoAuthorization["forOperation"]>;
type AuthorizationActions = Pick<Authorization, "authorize" | "checkLoginContinuation" | "resume">;
type CompletedAuthorization = Exclude<Awaited<ReturnType<Authorization["resume"]>>, { kind: "login_required" }>;

export function createAuthorizationHandlers(deps: {
  authorization: {
    forOperation: (operation: Parameters<CustomSsoAuthorization["forOperation"]>[0]) => AuthorizationActions;
  };
  operations: ReturnType<typeof createSubjectAccessOperations>;
  logger: { warn: (fields: Record<string, unknown>, message: string) => void };
  loginEndpoint: string;
  cookieSecure: boolean;
  retryAfterSeconds: number;
}) {
  const boundary = createSubjectAccessHttpAdapter();
  const cookieOptions = { secure: deps.cookieSecure };
  function redirectError(c: Context, redirectUrl: string, error: "access_denied" | "login_required", state?: string) {
    const target = new URL(redirectUrl);
    target.searchParams.set("error", error);
    if (state !== undefined) target.searchParams.set("state", state);
    return c.redirect(target.href);
  }
  function redirectAuthorization(c: Context, data: CompletedAuthorization) {
    if (data.kind === "denied" || data.kind === "silent_denied") {
      deps.logger.warn(
        {
          event: "application.admission.denied",
          outcome: "no-match",
          protocol: "custom_sso",
          clientCode: data.clientCode,
          requestId: getRequestId(c) ?? c.req.header("x-request-id") ?? null,
          traceId: getTraceId(c),
        },
        "Application admission denied",
      );
      return data.kind === "silent_denied"
        ? redirectError(c, data.redirectUrl, "access_denied", data.state)
        : c.redirect(buildApplicationAccessDeniedPath(data.clientCode));
    }
    if (data.kind === "silent_login_required") return redirectError(c, data.redirectUrl, "login_required", data.state);
    const callback = new URL(data.callbackEndpoint);
    callback.searchParams.set("client", data.clientCode);
    callback.searchParams.set("redirectUrl", data.redirectUrl);
    callback.searchParams.set("code", data.code);
    callback.searchParams.delete("state");
    if (data.state !== undefined) callback.searchParams.set("state", data.state);
    return c.redirect(callback.href);
  }
  async function run<T>(
    c: Context,
    cookie: string | undefined,
    action: (authorization: AuthorizationActions) => Promise<T>,
  ) {
    try {
      return await boundary.run(
        c,
        {
          clearCookiesOnInvalidSession: cookie === undefined ? [] : [GLOBAL_SESSION_COOKIE_NAME],
          cookieSecure: deps.cookieSecure,
          retryAfterSeconds: deps.retryAfterSeconds,
        },
        () => deps.operations.run((operation) => action(deps.authorization.forOperation(operation))),
      );
    } catch (error) {
      throw mapRetryableUnavailableError(error, { retryAfterSeconds: deps.retryAfterSeconds });
    }
  }
  const authorize: SsoRouteHandler<"authorize"> = async (c) => {
    const {
      client,
      redirectUrl,
      callbackUrl,
      state,
      resumeHandle,
      code_challenge,
      code_challenge_method,
      prompt,
      max_age,
    } = c.req.valid("query");
    const cookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const data = await run(c, cookie, (authorization) =>
      authorization.authorize({
        clientCode: client,
        redirectUrl,
        callbackUrl,
        state,
        codeChallenge: code_challenge,
        codeChallengeMethod: code_challenge_method,
        prompt,
        maxAge: max_age,
        browserBinding: getCookie(c, "custom_sso_continuation"),
        resumeHandle,
        globalSessionToken: cookie ?? (resumeHandle === undefined ? c.req.header("Authorization") : undefined),
      }),
    );
    if ("clearGlobalSessionCookie" in data && data.clearGlobalSessionCookie && cookie !== undefined) {
      expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME], cookieOptions);
    }
    if (data.kind !== "login") return redirectAuthorization(c, data);
    setCookie(c, "custom_sso_continuation", data.browserBinding, {
      httpOnly: true,
      sameSite: "Lax",
      ...cookieOptions,
      path: "/",
      maxAge: data.continuationTtlSeconds,
    });
    return c.redirect(
      appendNavigationParameters(deps.loginEndpoint, new URLSearchParams({ ssoReturn: data.continuation })),
    );
  };
  const loginGuard: SsoRouteHandler<"loginGuard"> = async (c) => {
    const { ssoReturn } = c.req.valid("query");
    const cookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const data = await run(c, cookie, (authorization) =>
      authorization.checkLoginContinuation({
        continuation: ssoReturn,
        browserBinding: getCookie(c, "custom_sso_continuation"),
        globalSessionToken: cookie,
      }),
    );
    const { decision, clientCode, clientName, reauth, clearGlobalSessionCookie } = data;
    if (clearGlobalSessionCookie && cookie !== undefined)
      expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME], cookieOptions);
    return c.json(
      resp.ok({ decision, clientCode, clientName, ...(reauth ? { reauth: true } : {}) }),
      HttpStatusCodes.OK,
    );
  };
  const resume: SsoRouteHandler<"resume"> = async (c) => {
    const { ssoReturn } = c.req.valid("query");
    const cookie = getCookie(c, GLOBAL_SESSION_COOKIE_NAME);
    const data = await run(c, cookie, (authorization) =>
      authorization.resume({
        continuation: ssoReturn,
        browserBinding: getCookie(c, "custom_sso_continuation"),
        globalSessionToken: cookie,
      }),
    );
    if (data.kind === "login_required") {
      if (data.clearGlobalSessionCookie) expireSessionCookies(c, [GLOBAL_SESSION_COOKIE_NAME], cookieOptions);
      throw new BadRequestError("登录状态已失效，请重新登录");
    }
    return redirectAuthorization(c, data);
  };
  return { authorize, loginGuard, resume };
}
