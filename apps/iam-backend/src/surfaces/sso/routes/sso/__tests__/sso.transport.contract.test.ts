import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  createSubjectAccessOperations,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import { encodeCustomSsoClientCode, sensitiveNoStore } from "@backend/platform/http/http";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createLogger } from "@backend/platform/runtime/logger";
import {
  CustomSsoClientAuthError,
  CustomSsoClientAuthRateLimitedError,
  CustomSsoExchangeFailure,
  type CustomSsoExchangeResult,
  InvalidSsoClientError,
} from "@backend/protocols/custom-sso/sso";
import { createAuthorizationHandlers } from "@backend/surfaces/sso/routes/sso/authorization.handlers";
import * as routes from "@backend/surfaces/sso/routes/sso/sso.routes";
import { createTokenHandler } from "@backend/surfaces/sso/routes/sso/token.handler";
import { AuthErrorCode, LoginPageGuardDecision } from "@iam/contracts-auth";
import { CommonErrorCode } from "@iam/contracts-core";
import { SubjectProjectionNotReadyError } from "@iam/contracts-core/subject-projection";

const continuation = "r".repeat(43);

function fixture({ trustProxy = true, cookieSecure = true }: { trustProxy?: boolean; cookieSecure?: boolean } = {}) {
  const calls: unknown[] = [];
  const reportExchangeFailure = mock();
  const exchange = mock(
    async (): Promise<CustomSsoExchangeResult> => ({
      sid: "token",
      ttl: 37,
      subject: {
        version: 5,
        subjectIdentifier: randomUUID(),
        profile: { customAttributes: { floor: 0 } },
      },
    }),
  );
  const operations = createSubjectAccessOperations({
    store: { read: async () => ({ kind: "present" as const, userId: 1, enabled: true, accessVersion: 1 }) },
  });
  const custom = {
    forOperation: () => ({
      async exchange<T = CustomSsoExchangeResult>(
        input: {
          clientCode: string;
          clientSecret: string;
          clientIp: string;
          code: string;
          invalidParameters?: boolean;
        },
        deliver?: (value: CustomSsoExchangeResult) => T | Promise<T>,
      ) {
        calls.push(input);
        if (input.invalidParameters)
          throw new CustomSsoExchangeFailure(new BadRequestError(), "not_attempted", { kind: "none" });
        const value = await exchange();
        return deliver ? await deliver(value) : value;
      },
    }),
  };
  const authorization = createAuthorizationHandlers({
    authorization: {
      forOperation: () => ({
        authorize: async () => ({
          kind: "login",
          browserBinding: "binding",
          continuation,
          continuationTtlSeconds: 60,
          clearGlobalSessionCookie: true,
        }),
        checkLoginContinuation: async () => ({
          decision: LoginPageGuardDecision.Login,
          clientCode: "client",
          clientName: "Client name",
          clearGlobalSessionCookie: true,
        }),
        resume: async ({ globalSessionToken }) => ({
          kind: "login_required",
          clearGlobalSessionCookie: globalSessionToken !== undefined,
        }),
      }),
    },
    operations,
    logger: { warn() {} },
    loginEndpoint: "/login",
    cookieSecure,
    retryAfterSeconds: 7,
  });
  const app = createRouter();
  app.openapi(routes.authorize, authorization.authorize);
  app.openapi(routes.loginGuard, authorization.loginGuard);
  app.openapi(routes.resume, authorization.resume);
  app.onError(createErrorHandler(createLogger({ nodeEnv: "test", logLevel: "silent" })));
  app.openAPIRegistry.registerComponent("securitySchemes", "CustomSsoBasic", {
    type: "http",
    scheme: "basic",
  });
  app.openAPIRegistry.registerPath(routes.token);
  app.post(
    "/token",
    sensitiveNoStore,
    createTokenHandler({
      custom,
      operations,
      retryAfterSeconds: 7,
      trustProxy,
      reportExchangeFailure,
    }),
  );
  app.doc31("/doc", { openapi: "3.1.0", info: { title: "SSO", version: "1" } });
  const request = (
    client = "client",
    body: BodyInit = new URLSearchParams({ code: "code", redirect_uri: "https://app.example/complete" }),
    contentType = "application/x-www-form-urlencoded",
    { secret = "secret", forwardedFor = "192.0.2.10" } = {},
  ) => ({
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${encodeCustomSsoClientCode(client)}:${secret}`).toString("base64")}`,
      "X-Forwarded-For": forwardedFor,
      "X-Request-Id": "exchange-request",
      "Content-Type": contentType,
    },
    body,
  });
  return { app, calls, exchange, request, reportExchangeFailure };
}

test.each(["client", "legacy:client/中文", "legacy%3Aclient", "😀".repeat(33)])(
  "Basic transports opaque client %s and emits only the narrow envelope",
  async (client) => {
    const f = fixture();
    const response = await f.app.request("/token", f.request(client));
    const body = await response.json();
    expect(response.status).toBe(200);
    expectSensitiveHeaders(response);
    expect(body.data).toEqual({
      sid: "token",
      ttl: 37,
      subject: {
        version: 5,
        subjectIdentifier: expect.any(String),
        profile: { customAttributes: { floor: 0 } },
      },
    });
    expect(f.calls[0]).toMatchObject({
      clientCode: client,
      clientSecret: "secret",
      clientIp: "192.0.2.10",
      code: "code",
      redirectUri: "https://app.example/complete",
      invalidParameters: false,
    });
    expect(response.headers.getSetCookie()).toEqual([]);
  },
);

test("authenticated exchange delivers the state from the protocol result", async () => {
  const f = fixture();
  f.exchange.mockResolvedValueOnce({
    sid: "token",
    ttl: 37,
    subject: { version: 5, subjectIdentifier: randomUUID() },
    state: "bound-state",
  });
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(200);
  expect((await response.json()).data).toMatchObject({ state: "bound-state" });
});

test("token accepts form Content-Type with mixed casing, whitespace and a charset", async () => {
  const f = fixture();
  const response = await f.app.request(
    "/token",
    f.request("client", undefined, "APPLICATION/X-WWW-FORM-URLENCODED ; charset=UTF-8"),
  );
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ data: { sid: "token" } });
});

test("a disabled subject outside a wrapped exchange returns 401 without clearing cookies", async () => {
  const f = fixture();
  f.exchange.mockRejectedValueOnce(new SubjectAccessDisabledError());
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.SessionInvalid });
  expect(response.headers.getSetCookie()).toEqual([]);
});

test("form endpoint rejects GET, query, JSON, duplicate parameters and preflight", async () => {
  const f = fixture();
  for (const [path, init] of [
    ["/token", { method: "GET" }],
    ["/token", { method: "OPTIONS" }],
    ["/token?code=attacker", f.request()],
    ["/token", f.request("client", "{}", "application/json")],
    ["/token", f.request("client", "code=a&code=b&redirect_uri=https://app.example/complete")],
  ] as const) {
    const response = await f.app.request(path, init);
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.headers.getSetCookie()).toEqual([]);
  }
  expect(f.exchange).not.toHaveBeenCalled();
});

test.each([new SubjectProjectionNotReadyError(), new SubjectAccessUnavailableError()])(
  "temporary failures preserve cookies with sanitized Retry-After",
  async (error) => {
    const f = fixture();
    f.exchange.mockRejectedValueOnce(error);
    const response = await f.app.request("/token", f.request());
    expect(response.status).toBe(503);
    expectSensitiveHeaders(response);
    expect(response.headers.get("retry-after")).toBe("7");
    expectNotAttempted(response);
    expect(response.headers.getSetCookie()).toEqual([]);
    const body = await response.text();
    expect(body).not.toContain("stack");
  },
);

test("OpenAPI retains POST Basic and form token contract", async () => {
  const f = fixture();
  const response = await f.app.request("/doc");
  expect(response.headers.get("Cache-Control")).toBeNull();
  const document = await response.json();
  expect(document.components.securitySchemes.CustomSsoBasic).toMatchObject({ type: "http", scheme: "basic" });
  expect(document.paths["/token"].post.security).toEqual([{ CustomSsoBasic: [] }]);
  expect(document.paths["/token"].post.requestBody.content).toHaveProperty("application/x-www-form-urlencoded");
  const tokenForm = document.paths["/token"].post.requestBody.content["application/x-www-form-urlencoded"].schema;
  expect(tokenForm.properties.code_verifier).toMatchObject({ type: "string" });
  expect(tokenForm.required).toEqual(["code", "redirect_uri"]);
  expect(document.components.schemas.LoginPageGuardResult).toMatchObject({
    properties: { reauth: { type: "boolean" } },
    required: ["decision", "clientCode", "clientName"],
  });
  expect(document.components.schemas.SsoTokenResult).toMatchObject({
    properties: { state: { type: "string" }, subject: { $ref: "#/components/schemas/CustomSsoSubjectProjectionV5" } },
  });
  expect(document.components.schemas.SsoTokenResult.required).not.toContain("state");
  expect(document.paths["/token"].post.responses["401"].headers["WWW-Authenticate"]).toBeDefined();
  expect(document.paths["/token"].post.responses["429"].headers["Retry-After"]).toMatchObject({
    schema: { type: "integer", minimum: 1 },
  });
  expect(document.paths["/token"]).not.toHaveProperty("get");
});

function expectSensitiveHeaders(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
}

test.each([
  ["/authorize?client=client&redirectUrl=https://app.example/complete&token=expired", 302],
  [`/login-guard?ssoReturn=${continuation}`, 200],
])("%s clears global_session only when the request includes it", async (path, status) => {
  const f = fixture();
  for (const cookie of [undefined, "global_session=", "global_session=expired"]) {
    const response = await f.app.request(path, { headers: cookie === undefined ? {} : { Cookie: cookie } });
    expect(response.status).toBe(status);
    expectSensitiveHeaders(response);
    const expired = response.headers.getSetCookie().filter((value) => value.startsWith("global_session="));
    expect(expired).toHaveLength(cookie === undefined ? 0 : 1);
    if (cookie !== undefined) expectExpiredCookie(expired[0], "global_session");
  }
});

test.each([false, true])(
  "Custom SSO redirects with only the handle and sets the cookie with secure=%s",
  async (cookieSecure) => {
    const f = fixture({ cookieSecure });
    const response = await f.app.request(
      "/authorize?client=client&redirectUrl=https://app.example/complete&state=opaque",
    );
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe(`/login?ssoReturn=${continuation}`);
    expect(response.headers.getSetCookie()).toEqual([
      `custom_sso_continuation=binding; Max-Age=60; Path=/; HttpOnly${cookieSecure ? "; Secure" : ""}; SameSite=Lax`,
    ]);
  },
);

test.each([undefined, "", "expired"])("resume with session %j returns 400 without a redirect", async (token) => {
  const f = fixture();
  const response = await f.app.request(`/resume?ssoReturn=${continuation}`, {
    headers: { Cookie: token === undefined ? "custom_sso_continuation=binding" : `global_session=${token}` },
  });
  expect(response.status).toBe(400);
  expectSensitiveHeaders(response);
  expect(response.headers.get("location")).toBeNull();
  const cookies = response.headers.getSetCookie();
  expect(cookies).toHaveLength(token === undefined ? 0 : 1);
  if (token !== undefined) expectExpiredCookie(cookies[0], "global_session");
});

function expectExpiredCookie(cookie: string | undefined, name: string) {
  expect(cookie?.split("; ")).toEqual(
    expect.arrayContaining([`${name}=`, "Max-Age=0", "Path=/", "HttpOnly", "Secure", "SameSite=Lax"]),
  );
}

function expectNotAttempted(response: Response) {
  expect(response.headers.get("X-IAM-Code-Consumption")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Client-Session-Revocation")).toBe("not_attempted");
  expect(response.headers.get("X-IAM-Token-Compensation")).toBe("not_attempted");
}

test.each([undefined, "Basic !!!", "Basic OnNlY3JldA==", "Basic JTAwOnNlY3JldA=="])(
  "invalid Basic header %j produces a challenge before exchange",
  async (authorization) => {
    const f = fixture();
    const request = f.request();
    const headers = new Headers(request.headers);
    if (authorization === undefined) headers.delete("Authorization");
    else headers.set("Authorization", authorization);
    const response = await f.app.request("/token", { ...request, headers });
    expect(response.status).toBe(401);
    expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
    expectNotAttempted(response);
    expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
    expect(f.calls).toEqual([]);
  },
);

test("a protocol authentication failure produces the Basic challenge", async () => {
  const f = fixture();
  f.exchange.mockRejectedValueOnce(new CustomSsoClientAuthError());
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(401);
  expect(response.headers.get("WWW-Authenticate")).toBe('Basic realm="Custom SSO"');
  expectNotAttempted(response);
  expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  expect(f.reportExchangeFailure).not.toHaveBeenCalled();
});

test("a protocol rate-limit failure produces Retry-After", async () => {
  const f = fixture();
  f.exchange.mockRejectedValueOnce(new CustomSsoClientAuthRateLimitedError(37));
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(429);
  expect(response.headers.get("Retry-After")).toBe("37");
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expectSensitiveHeaders(response);
  expectNotAttempted(response);
  expect(await response.json()).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
  expect(f.reportExchangeFailure).not.toHaveBeenCalled();
});

test("reports exchange classification on a rejected client configuration", async () => {
  const f = fixture();
  f.exchange.mockRejectedValueOnce(
    new CustomSsoExchangeFailure(new InvalidSsoClientError(), "not_attempted", { kind: "none" }),
  );
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(400);
  expect(response.headers.get("WWW-Authenticate")).toBeNull();
  expectNotAttempted(response);
  expect(await response.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  expect(f.reportExchangeFailure).toHaveBeenCalledWith(
    expect.objectContaining({ failureCode: AuthErrorCode.InvalidSsoClient }),
    { requestId: "exchange-request", traceId: null },
  );
});

test.each([
  { trustProxy: true, forwardedFor: "192.0.2.10, 203.0.113.5", clientIp: "192.0.2.10" },
  { trustProxy: true, forwardedFor: "", clientIp: "127.0.0.1" },
  { trustProxy: false, forwardedFor: "192.0.2.10", clientIp: "127.0.0.1" },
])(
  "passes $clientIp to exchange for trustProxy=$trustProxy and X-Forwarded-For=$forwardedFor",
  async ({ trustProxy, forwardedFor, clientIp }) => {
    const f = fixture({ trustProxy });
    const env = { server: { requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 32100 }) } };
    const response = await f.app.request("/token", f.request(undefined, undefined, undefined, { forwardedFor }), env);
    expect(response.status).toBe(200);
    expect(f.calls).toEqual([expect.objectContaining({ clientIp })]);
  },
);

test("missing peer address with an untrusted forwarded IP fails before exchange", async () => {
  const f = fixture({ trustProxy: false });
  const response = await f.app.request("/token", f.request());
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("7");
  expectNotAttempted(response);
  expect(f.calls).toEqual([]);
});
