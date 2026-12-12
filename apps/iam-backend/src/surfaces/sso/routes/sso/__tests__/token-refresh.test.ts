import { expect, mock, test } from "bun:test";
import { createSubjectAccessOperations } from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { AuthzMaintenanceError, AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { createLogger } from "@backend/platform/runtime/logger";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  CustomSsoRefreshFailure,
  type CustomSsoRefreshResult,
  InvalidSsoClientError,
} from "@backend/protocols/custom-sso/sso";
import { AuthErrorCode } from "@iam/contracts-auth";
import { createSsoEndpointsHandler } from "../sso.handlers";
import { endpointsConfiguration, token } from "../sso.routes";
import { registerTokenRefreshRoute } from "../token-refresh.handler";

const result: CustomSsoRefreshResult = { sid: "cs_access", ttl: 9, refreshToken: "cr_rotated", refreshTtl: 60 };

function fixture({
  tokenRefreshEndpoint,
  trustProxy = true,
}: {
  tokenRefreshEndpoint?: string;
  trustProxy?: boolean;
} = {}) {
  const app = createRouter();
  app.onError(createErrorHandler(createLogger({ nodeEnv: "test", logLevel: "silent" })));
  app.openAPIRegistry.registerComponent("securitySchemes", "CustomSsoBasic", { type: "http", scheme: "basic" });
  app.openAPIRegistry.registerPath(token);
  const reportRefreshFailure = mock();
  const issue = mock(
    async (_input: { clientCode: string; clientSecret: string; clientIp: string; refreshToken: string }) => result,
  );
  registerTokenRefreshRoute(app, {
    custom: {
      forOperation: () => ({
        async refresh<T = CustomSsoRefreshResult>(
          input: Parameters<typeof issue>[0] & { invalidParameters?: boolean },
          deliver?: (value: CustomSsoRefreshResult) => T | Promise<T>,
        ) {
          if (input.invalidParameters || !input.refreshToken) {
            throw new CustomSsoRefreshFailure(new BadRequestError(), "not_attempted", { kind: "none" });
          }
          const value = await issue(input);
          return deliver ? await deliver(value) : value;
        },
      }),
    },
    operations: createSubjectAccessOperations({ store: { read: async () => ({ kind: "absent" }) } }),
    retryAfterSeconds: 7,
    trustProxy,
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
    authorization = "Basic YXBwOnNlY3JldA==",
    forwardedFor = "192.0.2.10",
    peer,
  }: {
    path?: string;
    body?: string;
    contentType?: string;
    authorization?: string | null;
    forwardedFor?: string;
    peer?: string;
  } = {}) {
    return app.request(
      path,
      {
        method: "POST",
        headers: {
          ...(authorization === null ? {} : { Authorization: authorization }),
          "X-Forwarded-For": forwardedFor,
          "X-Request-Id": "refresh-request",
          "Content-Type": contentType,
        },
        body,
      },
      peer === undefined
        ? undefined
        : { server: { requestIP: () => ({ address: peer, family: "IPv4", port: 32100 }) } },
    );
  }

  return { app, refresh, issue, reportRefreshFailure };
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
  expect(f.issue).toHaveBeenCalledWith({
    clientCode: "app",
    clientSecret: "secret",
    clientIp: "192.0.2.10",
    refreshToken: "cr_initial",
    invalidParameters: false,
  });
});

function expectNotAttempted(response: Response) {
  expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
}

test.each([null, "Basic !!!"])("invalid refresh Basic header %j produces a challenge", async (authorization) => {
  const f = fixture();
  const unauthorized = await f.refresh({ authorization, body: "" });
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
  expectNotAttempted(unauthorized);
  expect(await unauthorized.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  expect(f.issue).not.toHaveBeenCalled();
});

test("maps protocol authentication and rate-limit failures to transport headers", async () => {
  const f = fixture();
  f.issue.mockRejectedValueOnce(new CustomSsoClientAuthError());
  const unauthorized = await f.refresh();
  expect(unauthorized.status).toBe(401);
  expect(unauthorized.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
  expectNotAttempted(unauthorized);
  expect(await unauthorized.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });

  f.issue.mockRejectedValueOnce(new CustomSsoClientAuthRateLimitedError(12));
  const blocked = await f.refresh();
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBe("12");
  expect(blocked.headers.get("WWW-Authenticate")).toBeNull();
  expectNotAttempted(blocked);
  expect(await blocked.json()).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
  expect(f.reportRefreshFailure).not.toHaveBeenCalled();
});

test("uses the Bun peer for refresh when proxy trust is disabled", async () => {
  const f = fixture({ trustProxy: false });
  const response = await f.refresh({ peer: "127.0.0.1" });
  expect(response.status).toBe(200);
  expect(f.issue).toHaveBeenCalledWith(expect.objectContaining({ clientIp: "127.0.0.1" }));
});

test("missing peer address fails before refresh", async () => {
  const f = fixture({ trustProxy: false });
  const unavailable = await f.refresh();
  expect(unavailable.status).toBe(503);
  expect(unavailable.headers.get("Retry-After")).toBe("7");
  expectNotAttempted(unavailable);
  expect(f.issue).not.toHaveBeenCalled();
});

test("reports refresh classification on a rejected client configuration", async () => {
  const f = fixture();
  f.issue.mockRejectedValueOnce(
    new CustomSsoRefreshFailure(new InvalidSsoClientError(), "not_attempted", { kind: "none" }),
  );
  const response = await f.refresh();
  expect(response.status).toBe(400);
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expectNotAttempted(response);
  expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  expect(f.reportRefreshFailure).toHaveBeenCalledWith(
    expect.objectContaining({ failureCode: AuthErrorCode.InvalidSsoClient }),
    { requestId: "refresh-request", traceId: null },
  );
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
  expectNotAttempted(maintenance);
  expect(f.reportRefreshFailure).toHaveBeenCalledWith(
    expect.objectContaining({ failureCode: new AuthzMaintenanceError().code }),
    { requestId: "refresh-request", traceId: null },
  );
});

test("a retriable refresh delivery failure reports no token compensation", async () => {
  const f = fixture();
  const failure = new CustomSsoRefreshFailure(new Error("Delivery failed"), "consumed", {
    kind: "refresh_delivery_retriable",
  });
  f.issue.mockRejectedValueOnce(failure);

  const response = await f.refresh();
  expect(response.status).toBe(500);
  expect(response.headers.get("X-IAM-Refresh-Outcome")).toBe("consumed");
  expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
  expect(f.reportRefreshFailure).toHaveBeenCalledWith(failure, { requestId: "refresh-request", traceId: null });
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
  expect(refresh.responses["401"].headers["WWW-Authenticate"]).toBeDefined();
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
