import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  createSubjectAccessOperations,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import {
  customSsoLocalSessionCookieName,
  encodeCustomSsoClientCode,
  sensitiveNoStore,
} from "@backend/platform/http/http";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createLogger } from "@backend/platform/runtime/logger";
import { InvalidSsoClientError } from "@backend/protocols/custom-sso/authorization.error";
import type { CustomSsoClientAuthRateLimiter } from "@backend/protocols/custom-sso/client-auth-rate-limit";
import type { CustomSsoExchangeResult } from "@backend/protocols/custom-sso/protocol/operations";
import { CustomSsoExchangeFailure } from "@backend/protocols/custom-sso/protocol/operations";
import { createAuthorizationHandlers } from "@backend/surfaces/sso/routes/sso/authorization.handlers";
import { createCallbackHandler } from "@backend/surfaces/sso/routes/sso/callback.handler";
import * as routes from "@backend/surfaces/sso/routes/sso/sso.routes";
import { createTokenHandler } from "@backend/surfaces/sso/routes/sso/token.handler";
import { AuthErrorCode, LoginPageGuardDecision } from "@iam/contracts-auth";
import { CommonErrorCode, RETRYABLE_SERVICE_UNAVAILABLE } from "@iam/contracts-core";
import { SubjectProjectionNotReadyError } from "@iam/contracts-core/subject-projection";

type CustomSsoManagedResult = {
  token: string;
  ttl: number;
  redirectUrl: string;
  state?: string;
};

const continuation = "r".repeat(43);

function fixture({ trustProxy = true }: { trustProxy?: boolean } = {}) {
  const calls: unknown[] = [];
  const consumed = new Set<string>();
  const failures = new Map<string, number>();
  const clientAuthRateLimiter = {
    isBlocked: mock<CustomSsoClientAuthRateLimiter["isBlocked"]>(async (clientCode, ip) =>
      (failures.get(JSON.stringify([clientCode, ip])) ?? 0) >= 5
        ? { blocked: true, retryAfterSeconds: 37 }
        : { blocked: false },
    ),
    recordFailure: mock<CustomSsoClientAuthRateLimiter["recordFailure"]>(async (clientCode, ip) => {
      const key = JSON.stringify([clientCode, ip]);
      failures.set(key, (failures.get(key) ?? 0) + 1);
    }),
    clear: mock<CustomSsoClientAuthRateLimiter["clear"]>(async (clientCode, ip) => {
      failures.delete(JSON.stringify([clientCode, ip]));
    }),
  };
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
  const callback = mock(
    async (): Promise<CustomSsoManagedResult> => ({
      token: "managed-token",
      ttl: 37,
      redirectUrl: "https://app.example/complete",
      state: "trusted state",
    }),
  );
  const operations = createSubjectAccessOperations({
    barrier: { readCommittedTransitionId: async () => randomUUID() },
    revocation: {
      revokePrincipalSession: async () => ({
        userSessionsTerminated: 0,
        clientSessionsTerminated: 0,
        results: [],
        unfinished: [],
      }),
      revokeUserSessions: async () => ({
        userSessionsTerminated: 0,
        clientSessionsTerminated: 0,
        results: [],
        unfinished: [],
      }),
    },
  });
  const custom = {
    forOperation: () => ({
      async exchange<T = CustomSsoExchangeResult>(
        input: { clientCode: string; clientSecret: string; code: string; invalidParameters?: boolean },
        deliver?: (value: CustomSsoExchangeResult) => T | Promise<T>,
      ) {
        calls.push(input);
        if (input.clientSecret !== "secret") throw new InvalidSsoClientError();
        const key = JSON.stringify([input.clientCode, input.code]);
        if (input.invalidParameters || consumed.has(key)) throw new BadRequestError();
        const value = await exchange();
        consumed.add(key);
        return deliver ? await deliver(value) : value;
      },
      async completeCallback<T = CustomSsoManagedResult>(
        _input: unknown,
        deliver?: (value: CustomSsoManagedResult) => T | Promise<T>,
      ) {
        const value = await callback();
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
      clientAuthRateLimiter,
      trustProxy,
    }),
  );
  app.openapi(routes.callback, createCallbackHandler({ custom, operations, retryAfterSeconds: 7 }));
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
      "Content-Type": contentType,
    },
    body,
  });
  const tokenRequest = ({
    client = "client",
    code = "code",
    secret,
    forwardedFor,
  }: {
    client?: string;
    code?: string;
    secret?: string;
    forwardedFor?: string;
  } = {}) =>
    request(client, new URLSearchParams({ code, redirect_uri: "https://app.example/complete" }), undefined, {
      secret,
      forwardedFor,
    });
  return { app, calls, exchange, callback, request, tokenRequest, clientAuthRateLimiter };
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
      code: "code",
      redirectUri: "https://app.example/complete",
      invalidParameters: false,
    });
    expect(response.headers.getSetCookie()).toEqual([]);
  },
);

test.each(["legacy:client/中文", "😀".repeat(33)])(
  "managed callback encodes cookie %s and only renders accepted state",
  async (client) => {
    const f = fixture();
    const response = await f.app.request(
      `/callback?${new URLSearchParams({ client, code: "code", redirectUrl: "https://app.example/complete", state: "attacker" })}`,
    );
    expect(response.status).toBe(302);
    expectSensitiveHeaders(response);
    const location = new URL(response.headers.get("location") ?? "");
    expect(location.searchParams.get("state")).toBe("trusted state");
    expect([...location.searchParams.keys()].sort()).toEqual(["state", "token"]);
    const cookies = response.headers.getSetCookie();
    expect(cookies).toEqual([expect.stringContaining(`${customSsoLocalSessionCookieName(client)}=managed-token`)]);
    for (const cookie of cookies) {
      expect(cookie).toContain("HttpOnly");
      expect(cookie).toContain("SameSite=Lax");
      expect(cookie).toContain("Max-Age=37");
    }
  },
);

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
  expect(document.components.schemas.SsoTokenResult).toMatchObject({
    properties: { subject: { $ref: "#/components/schemas/CustomSsoSubjectProjectionV5" } },
  });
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

test("Custom SSO redirects to login with only the handle and sets an HTTP-compatible continuation cookie", async () => {
  const f = fixture();
  const response = await f.app.request(
    "/authorize?client=client&redirectUrl=https://app.example/complete&state=opaque",
  );
  expect(response.status).toBe(302);
  expect(response.headers.get("location")).toBe(`/login?ssoReturn=${continuation}`);
  expect(response.headers.getSetCookie()).toEqual([
    "custom_sso_continuation=binding; Max-Age=60; Path=/; HttpOnly; SameSite=Lax",
  ]);
});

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

test.each([
  ["unrelated=retain", []],
  ["global_session=stale", ["global_session"]],
  ["local_client_session=", ["local_client_session"]],
  ["global_session=stale; local_client_session=stale", ["global_session", "local_client_session"]],
])("disabled callback expires only the session cookies it received (%s)", async (cookie, expectedNames) => {
  const f = fixture();
  f.callback.mockRejectedValueOnce(new SubjectAccessDisabledError());
  const response = await f.app.request("/callback?client=client&code=code&redirectUrl=https://app.example/complete", {
    headers: { Cookie: cookie },
  });
  expect(response.status).toBe(401);
  expectSensitiveHeaders(response);
  const expired = response.headers.getSetCookie();
  expect(expired).toHaveLength(expectedNames.length);
  for (const [index, name] of expectedNames.entries()) expectExpiredCookie(expired[index], name);
});

function expectExpiredCookie(cookie: string | undefined, name: string) {
  expect(cookie?.split("; ")).toEqual(
    expect.arrayContaining([`${name}=`, "Max-Age=0", "Path=/", "HttpOnly", "SameSite=Lax"]),
  );
  expect(cookie).not.toContain("Secure");
}

test("five failed client authentications block the first forwarded IP without consuming its code", async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 5; attempt++) {
    const failure = await f.app.request("/token", f.tokenRequest({ secret: "wrong" }));
    expect(failure.status).toBe(400);
    expect(await failure.json()).toMatchObject({ code: AuthErrorCode.InvalidSsoClient });
  }

  const blocked = await f.app.request("/token", f.tokenRequest({ forwardedFor: "192.0.2.10, 203.0.113.5" }));
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBe("37");
  expectSensitiveHeaders(blocked);
  expect(await blocked.json()).toMatchObject({ code: AuthErrorCode.SsoClientAuthRateLimited });
  expect(f.calls).toHaveLength(5);
  expect(blocked.headers.get("X-IAM-Code-Consumption")).toBeNull();
  expect(blocked.headers.get("X-IAM-Client-Session-Revocation")).toBeNull();

  const otherClient = await f.app.request("/token", f.tokenRequest({ client: "other" }));
  expect(otherClient.status).toBe(200);
  const otherIp = await f.app.request("/token", f.tokenRequest({ forwardedFor: "192.0.2.11" }));
  expect(otherIp.status).toBe(200);
});

test("a successful exchange clears prior client authentication failures for that Client and IP", async () => {
  const f = fixture();
  for (const code of ["first", "second"]) {
    for (let attempt = 0; attempt < 4; attempt++) {
      const failure = await f.app.request("/token", f.tokenRequest({ code, secret: "wrong" }));
      expect(failure.status).toBe(400);
    }
    const accepted = await f.app.request("/token", f.tokenRequest({ code }));
    expect(accepted.status).toBe(200);
  }
});

test("post-authentication wrapped invalid-client rejections do not count toward the auth failure limit", async () => {
  const f = fixture();
  for (let attempt = 0; attempt < 4; attempt++) {
    expect((await f.app.request("/token", f.tokenRequest({ secret: "wrong" }))).status).toBe(400);
  }

  f.exchange.mockRejectedValueOnce(
    new CustomSsoExchangeFailure(
      new InvalidSsoClientError(),
      "not_attempted",
      {
        status: "terminated",
        target: {
          kind: "clientSession",
          id: randomUUID(),
          instance: randomUUID(),
          userSessionId: randomUUID(),
          subjectIdentifier: randomUUID(),
          clientId: "client",
        },
      },
      "not_attempted",
    ),
  );
  const failure = await f.app.request("/token", f.tokenRequest());
  expect(failure.status).toBe(400);
  expect(failure.headers.get("X-IAM-Client-Session-Revocation")).toBe("terminated");
  expect((await f.app.request("/token", f.tokenRequest())).status).toBe(200);
});

test.each([true, false])("uses the Bun peer without a trusted forwarded IP (trustProxy=%s)", async (trustProxy) => {
  const f = fixture({ trustProxy });
  const env = { server: { requestIP: () => ({ address: "127.0.0.1", family: "IPv4", port: 32100 }) } };
  for (let attempt = 1; attempt <= 5; attempt++) {
    const forwardedFor = trustProxy ? "" : `192.0.2.${attempt}`;
    const failure = await f.app.request("/token", f.tokenRequest({ secret: "wrong", forwardedFor }), env);
    expect(failure.status).toBe(400);
  }
  const blocked = await f.app.request("/token", f.tokenRequest({ forwardedFor: trustProxy ? "" : "192.0.2.10" }), env);
  expect(blocked.status).toBe(429);
  expect(blocked.headers.get("Retry-After")).toBe("37");
});

test("missing peer address with an untrusted forwarded IP fails before exchange", async () => {
  const f = fixture({ trustProxy: false });
  const response = await f.app.request("/token", f.tokenRequest());
  expect(response.status).toBe(503);
  expect(response.headers.get("Retry-After")).toBe("7");
  expect(f.calls).toEqual([]);
});

test.each(["isBlocked", "recordFailure", "clear"] as const)(
  "a limiter %s outage returns a retryable 503 without leaking Redis details",
  async (action) => {
    const f = fixture();
    f.clientAuthRateLimiter[action].mockRejectedValueOnce(
      Object.assign(new Error("redis://private"), {
        retryability: RETRYABLE_SERVICE_UNAVAILABLE,
      }),
    );
    const response = await f.app.request(
      "/token",
      f.tokenRequest({
        secret: action === "recordFailure" ? "wrong" : "secret",
      }),
    );
    expect(response.status).toBe(503);
    expect(response.headers.get("Retry-After")).toBe("7");
    expectSensitiveHeaders(response);
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.InternalError, data: null });
    if (action === "isBlocked") expect(f.calls).toEqual([]);
  },
);
