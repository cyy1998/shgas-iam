import { expect, mock, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createRouter } from "@iam/api-core/core/create-router";
import { sensitiveNoStore } from "@iam/api-core/http";
import { customSsoLocalSessionCookieName, encodeCustomSsoClientCode } from "@iam/api-core/http/custom-sso-transport";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { SubjectProjectionNotReadyError } from "@iam/client-subject-projection";
import { LoginPageGuardDecision } from "@iam/contracts";
import type { CustomSsoExchangeResult } from "@iam/custom-sso";
import { BadRequestError } from "@iam/runtime/errors";
import { createLogger } from "@iam/runtime/logger";
import {
  createSubjectAccessOperations,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "@iam/subject-access";
import { createAuthorizationHandlers } from "@sso-api/routes/sso/authorization.handlers";
import { createCallbackHandler } from "@sso-api/routes/sso/callback.handler";
import * as routes from "@sso-api/routes/sso/sso.routes";
import { createTokenHandler } from "@sso-api/routes/sso/token.handler";

type CustomSsoManagedResult = {
  token: string;
  ttl: number;
  redirectUrl: string;
  state?: string;
};

function fixture() {
  const calls: unknown[] = [];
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
        input: { clientCode: string; invalidParameters?: boolean },
        deliver?: (value: CustomSsoExchangeResult) => T | Promise<T>,
      ) {
        calls.push(input);
        if (input.invalidParameters) throw new BadRequestError();
        const value = await exchange();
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
          clientCode: "client",
          redirectUrl: "https://app.example/complete",
          callbackEndpoint: "https://app.example/callback",
          redeemer: "managed",
          browserBinding: "binding",
          continuation: "return",
          continuationTtlSeconds: 60,
          clearGlobalSessionCookie: true,
        }),
        checkLoginContinuation: async () => ({
          decision: LoginPageGuardDecision.Login,
          clearGlobalSessionCookie: true,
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
  app.onError(createErrorHandler(createLogger({ nodeEnv: "test", logLevel: "silent" })));
  app.openAPIRegistry.registerComponent("securitySchemes", "CustomSsoBasic", {
    type: "http",
    scheme: "basic",
  });
  app.openAPIRegistry.registerPath(routes.token);
  app.post("/token", sensitiveNoStore, createTokenHandler({ custom, operations, retryAfterSeconds: 7 }));
  app.openapi(routes.callback, createCallbackHandler({ custom, operations, retryAfterSeconds: 7 }));
  app.doc31("/doc", { openapi: "3.1.0", info: { title: "SSO", version: "1" } });
  const request = (
    client = "client",
    body: BodyInit = new URLSearchParams({ code: "code", redirect_uri: "https://app.example/complete" }),
    contentType = "application/x-www-form-urlencoded",
  ) => ({
    method: "POST",
    headers: {
      Authorization: `Basic ${Buffer.from(`${encodeCustomSsoClientCode(client)}:secret`).toString("base64")}`,
      "Content-Type": contentType,
    },
    body,
  });
  return { app, calls, exchange, callback, request };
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
  expect(document.paths["/token"]).not.toHaveProperty("get");
});

function expectSensitiveHeaders(response: Response) {
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(response.headers.get("Pragma")).toBe("no-cache");
  expect(response.headers.get("Referrer-Policy")).toBe("no-referrer");
}

test.each([
  ["/authorize", 302],
  ["/login-guard", 200],
])("%s clears global_session only when the request includes it", async (path, status) => {
  const f = fixture();
  for (const cookie of [undefined, "global_session=", "global_session=expired"]) {
    const response = await f.app.request(
      `${path}?client=client&redirectUrl=https://app.example/complete&token=expired`,
      {
        headers: cookie === undefined ? {} : { Cookie: cookie },
      },
    );
    expect(response.status).toBe(status);
    expectSensitiveHeaders(response);
    const expired = response.headers.getSetCookie().filter((value) => value.startsWith("global_session="));
    expect(expired).toHaveLength(cookie === undefined ? 0 : 1);
    if (cookie !== undefined) expectExpiredCookie(expired[0], "global_session");
  }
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
