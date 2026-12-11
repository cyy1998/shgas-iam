import { expect, mock, test } from "bun:test";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { AuthzMaintenanceError, AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { createLogger } from "@backend/platform/runtime/logger";
import {
  CustomSsoRefreshFailure,
  type CustomSsoRefreshResult,
  InvalidSsoClientError,
} from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import { createSsoEndpointsHandler } from "../sso.handlers";
import { endpointsConfiguration, token } from "../sso.routes";
import { registerTokenRefreshRoute } from "../token-refresh.handler";

const result: CustomSsoRefreshResult = { sid: "cs_access", ttl: 9, refreshToken: "cr_rotated", refreshTtl: 60 };

function fixture({ tokenRefreshEndpoint }: { tokenRefreshEndpoint?: string } = {}) {
  const app = createRouter();
  app.onError(createErrorHandler(createLogger({ nodeEnv: "test", logLevel: "silent" })));
  app.openAPIRegistry.registerComponent("securitySchemes", "CustomSsoBasic", { type: "http", scheme: "basic" });
  app.openAPIRegistry.registerPath(token);
  const limiter = {
    isBlocked: mock(
      async (): Promise<{ blocked: false } | { blocked: true; retryAfterSeconds: number }> => ({
        blocked: false,
      }),
    ),
    recordFailure: mock(async (_clientCode: string, _ip: string) => {}),
    clear: mock(async (_clientCode: string, _ip: string) => {}),
  };
  const reportRefreshFailure = mock();
  const issue = mock(async () => result);
  registerTokenRefreshRoute(app, {
    custom: {
      forOperation: () => ({
        async refresh<T = CustomSsoRefreshResult>(
          input: { clientSecret: string; refreshToken: string; invalidParameters?: boolean },
          deliver?: (value: CustomSsoRefreshResult) => T | Promise<T>,
        ) {
          if (input.clientSecret !== "secret") throw new InvalidSsoClientError();
          if (input.invalidParameters || !input.refreshToken) {
            throw new CustomSsoRefreshFailure(new BadRequestError(), "not_attempted", { kind: "none" });
          }
          const value = await issue();
          return deliver ? await deliver(value) : value;
        },
      }),
    },
    operations: createSubjectAccessOperations({ store: { read: async () => ({ kind: "absent" }) } }),
    retryAfterSeconds: 7,
    clientAuthRateLimiter: limiter,
    trustProxy: true,
    reportRefreshFailure,
  });
  app.openapi(
    endpointsConfiguration,
    createSsoEndpointsHandler({
      config: {
        ssoOrigin: "https://iam.example/",
        authorizationEndpoint: "/sso/authorize",
        logoutEndpoint: "/sso/logout",
        thirdPartyOAEndpoint: "/sso/thirdparty/oa",
        tokenRefreshEndpoint,
      },
    }),
  );
  app.doc31("/doc", { openapi: "3.1.0", info: { title: "SSO", version: "1" } });
  function refresh({
    path = "/token/refresh",
    body = "refresh_token=cr_initial",
    contentType = "application/x-www-form-urlencoded",
    secret = "secret",
  } = {}) {
    return app.request(path, {
      method: "POST",
      headers: {
        Authorization: `Basic ${Buffer.from(`app:${secret}`).toString("base64")}`,
        "X-Forwarded-For": "192.0.2.10",
        "X-Request-Id": "refresh-request",
        "Content-Type": contentType,
      },
      body,
    });
  }

  return { app, refresh, issue, limiter, reportRefreshFailure };
}

test("accepts only a single nonempty refresh_token form parameter", async () => {
  const f = fixture();
  for (const request of [
    { path: "/token/refresh?refresh_token=other" },
    { contentType: "application/json", body: '{"refresh_token":"cr_initial"}' },
    { body: "refresh_token=first&refresh_token=second" },
    { body: "refresh_token=first&extra=field" },
    { body: "refresh_token=" },
    { body: "" },
  ]) {
    const response = await f.refresh(request);
    expect(response.status).toBe(400);
    expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
    expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  }
  expect(f.issue).not.toHaveBeenCalled();

  const accepted = await f.refresh({ contentType: "Application/X-Www-Form-Urlencoded; charset=UTF-8" });
  expect(accepted.status).toBe(200);
  expect(accepted.headers.get("Cache-Control")).toBe("no-store");
  expect(await accepted.json()).toMatchObject({ data: result });
  expect(f.limiter.clear).toHaveBeenCalledWith("app", "192.0.2.10");
});

test("records invalid Basic credentials before parameter validation and enforces the limiter", async () => {
  const f = fixture();
  const unauthorized = await f.refresh({ secret: "wrong", body: "" });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  expect(unauthorized.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  expect(unauthorized.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
  expect(await unauthorized.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  expect(f.limiter.recordFailure).toHaveBeenCalledWith("app", "192.0.2.10");

  f.limiter.isBlocked.mockResolvedValueOnce({ blocked: true, retryAfterSeconds: 12 });
  const blocked = await f.refresh();
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBe("12");
  expect(blocked.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  expect(blocked.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  expect(blocked.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
  expect(await blocked.json()).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
  expect(f.issue).not.toHaveBeenCalled();

  f.limiter.isBlocked.mockRejectedValueOnce(new AuthzMaintenanceError());
  const unavailable = await f.refresh();
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  expect(unavailable.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  expect(unavailable.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
});

test("maps replay and maintenance failures to distinct HTTP outcomes and reports", async () => {
  const f = fixture();
  const replay = new CustomSsoRefreshFailure(new AuthzUnauthorizedError(), "consumed", {
    kind: "replay_family_revoked",
    status: "revoked",
  });
  f.issue.mockRejectedValueOnce(replay);
  const replayed = await f.refresh();
  expect(replayed.status).toBe(401);
  expect(replayed.headers.get("X-IAM-Refresh-Outcome")).toBe("consumed");
  expect(replayed.headers.get("X-IAM-Token-Compensation")).toBe("revoked");
  expect(replayed.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
  expect(replayed.headers.get("X-IAM-Code-Consumption")).toBeNull();
  expect(f.reportRefreshFailure).toHaveBeenCalledWith(replay, { requestId: "refresh-request", traceId: null });

  f.issue.mockRejectedValueOnce(
    new CustomSsoRefreshFailure(new AuthzMaintenanceError(), "not_attempted", { kind: "none" }),
  );
  const maintenance = await f.refresh();
  expect(maintenance.status).toBe(503);
  expect(maintenance.headers.get("Retry-After")).toBe("7");
  expect(maintenance.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  expect(f.limiter.recordFailure).not.toHaveBeenCalled();
});

test("documents form-only refresh with required response fields and optional discovery", async () => {
  const f = fixture({ tokenRefreshEndpoint: "/sso/token/refresh" });
  const response = await f.app.request("/doc");
  const document = await response.json();
  const refresh = document.paths["/token/refresh"].post;
  expect(refresh.security).toEqual([{ CustomSsoBasic: [] }]);
  expect(refresh.requestBody.content).toEqual({
    "application/x-www-form-urlencoded": {
      schema: {
        type: "object",
        properties: { refresh_token: { type: "string", minLength: 1 } },
        required: ["refresh_token"],
        additionalProperties: false,
      },
    },
  });
  for (const status of ["429", "503"]) {
    expect(refresh.responses[status].headers["Retry-After"]).toBeDefined();
  }
  expect(document.components.schemas.SsoTokenRefreshResult.required).toEqual([
    "sid",
    "ttl",
    "refreshToken",
    "refreshTtl",
  ]);
  expect(document.components.schemas.SsoTokenResult.required).toEqual(["sid", "ttl", "subject"]);
  const discovery = await f.app.request("/.well-known/authentication-configuration");
  expect(await discovery.json()).toMatchObject({
    data: { tokenRefreshEndpoint: "https://iam.example/sso/token/refresh" },
  });
  const legacyDiscovery = await fixture().app.request("/.well-known/authentication-configuration");
  expect((await legacyDiscovery.json()).data).not.toHaveProperty("tokenRefreshEndpoint");
});
