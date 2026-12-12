import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import {
  IamRootClientUnauthorizedError,
  SubjectAccessDisabledError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { CustomSsoRequestMismatchError } from "@backend/protocols/custom-sso/sso";
import { createDeliveryHandlers } from "@backend/surfaces/sso/routes/sso/delivery.handlers";
import * as routes from "@backend/surfaces/sso/routes/sso/sso.routes";
import { CommonErrorCode } from "@iam/contracts-core";
import { SubjectProjectionNotReadyError } from "@iam/contracts-core/subject-projection";
import { Hono } from "hono";
import pino from "pino";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";
const subjectName = "已发布姓名";
const rootCookie = "global_session=root-token";
const localCookie = "local_gateway_session=local-token";
const headersWithBothCookies = { Cookie: `${rootCookie}; ${localCookie}` };

function fixture(options: { failure?: Error } = {}) {
  const logger = pino({ level: "silent" });
  const received: Array<{ route: "authz" | "userInfo"; token: string; clientCode: string }> = [];
  const handlers = createDeliveryHandlers({
    cookieSecure: true,
    retryAfterSeconds: 7,
    async authorizeLocalSession(token, clientCode) {
      received.push({ route: "authz", token, clientCode });
      if (options.failure) throw options.failure;
      if (token !== "local-token") throw new AuthzUnauthorizedError("未登录");
      if (clientCode !== "gateway") throw new CustomSsoRequestMismatchError();
      return Buffer.from(JSON.stringify({ version: 1, subjectIdentifier, name: subjectName }), "utf8").toString(
        "base64",
      );
    },
    async resolveUserInfo(token, clientCode) {
      received.push({ route: "userInfo", token, clientCode });
      if (options.failure) throw options.failure;
      const expected = clientCode === "iam" ? "root-token" : "local-token";
      if (token !== expected) throw new AuthzUnauthorizedError("未登录");
      if (clientCode !== "iam" && clientCode !== "gateway") throw new CustomSsoRequestMismatchError();
      return {
        version: 5,
        subjectIdentifier,
        profile: { name: subjectName },
      };
    },
  });
  const router = createRouter().openapi(routes.authz, handlers.authz).openapi(routes.userInfo, handlers.userInfo);
  const app = new Hono().onError(createErrorHandler(logger)).route("/sso", router);
  return { app, received };
}

test.each([
  ["iam", "root-token"],
  ["gateway", "local-token"],
])("user-info prefers the %s cookie over Authorization and sets no-store", async (Client, expectedToken) => {
  const { app, received } = fixture();
  const response = await app.request("/sso/user-info", {
    headers: { ...headersWithBothCookies, Client, Authorization: "stale-header" },
  });
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    data: { version: 5, subjectIdentifier, profile: { name: subjectName } },
  });
  expect(received).toEqual([{ route: "userInfo", token: expectedToken, clientCode: Client }]);
});

test("authz uses the raw Authorization header when only the IAM root cookie is present", async () => {
  const { app, received } = fixture();
  const response = await app.request("/sso/authz", {
    headers: { Client: "gateway", "X-Forwarded-Uri": "/work", Cookie: rootCookie, Authorization: "local-token" },
  });
  expect(response.status).toBe(200);
  const { data } = await response.json();
  expect(response.headers.get("X-User-Info")).toBe(data);
  expect(JSON.parse(Buffer.from(data, "base64").toString("utf8"))).toEqual({
    version: 1,
    subjectIdentifier,
    name: subjectName,
  });
  expect(received).toEqual([{ route: "authz", token: "local-token", clientCode: "gateway" }]);
});

test("authz ignores the IAM root cookie even when Client is iam", async () => {
  const { app, received } = fixture();
  const response = await app.request("/sso/authz", {
    headers: { Client: "iam", "X-Forwarded-Uri": "/work", Cookie: rootCookie },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "未登录" });
  expect(response.headers.getSetCookie()).toEqual([]);
  expect(received).toEqual([]);
});

test.each([
  ["iam", "global_session", "root-token"],
  ["gateway", "local_gateway_session", "local-token"],
])(
  "user-info clears only the invalid %s cookie even with a valid Authorization header",
  async (Client, name, Authorization) => {
    const { app } = fixture();
    const response = await app.request("/sso/user-info", {
      headers: { Client, Cookie: `${name}=expired`, Authorization },
    });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([
      `${name}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`,
    ]);
  },
);

test("user-info preserves the IAM root cookie when IAM client delivery is disabled", async () => {
  const { app } = fixture({ failure: new IamRootClientUnauthorizedError() });
  const response = await app.request("/sso/user-info", {
    headers: { Client: "iam", Cookie: rootCookie },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each(["user-info", "authz"])("%s preserves the cookie when the token belongs to another client", async (route) => {
  const { app } = fixture();
  const response = await app.request(`/sso/${route}`, {
    headers: { Client: "other", Cookie: "local_other_session=local-token", "X-Forwarded-Uri": "/work" },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each(["user-info", "authz"])("%s clears the source cookie when Subject Access is disabled", async (route) => {
  const { app } = fixture({ failure: new SubjectAccessDisabledError() });
  const response = await app.request(`/sso/${route}`, {
    headers: { ...headersWithBothCookies, Client: "gateway", "X-Forwarded-Uri": "/work" },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.SessionInvalid });
  expect(response.headers.getSetCookie()).toEqual([
    "local_gateway_session=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax",
  ]);
});

test.each([
  ["user-info", CommonErrorCode.SubjectProjectionNotReady, new SubjectProjectionNotReadyError()],
  ["authz", CommonErrorCode.SubjectProjectionNotReady, new SubjectProjectionNotReadyError()],
  ["user-info", CommonErrorCode.SubjectAccessUnavailable, new SubjectAccessUnavailableError()],
  ["authz", CommonErrorCode.SubjectAccessUnavailable, new SubjectAccessUnavailableError()],
])("%s maps %s to 503 with Retry-After and keeps the cookie", async (route, expectedCode, failure) => {
  const { app } = fixture({ failure });
  const response = await app.request(`/sso/${route}`, {
    headers: { ...headersWithBothCookies, Client: "gateway", "X-Forwarded-Uri": "/work" },
  });
  expect(response.status).toBe(503);
  expect(await response.json()).toMatchObject({ code: expectedCode });
  expect(response.headers.get("Retry-After")).toBe("7");
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each([undefined, "%GG", "a".repeat(65)])(
  "user-info and authz reject invalid Client %s with their own response contracts",
  async (client) => {
    const { app } = fixture();
    const headers = new Headers({ ...headersWithBothCookies, "X-Forwarded-Uri": "/work" });
    if (client !== undefined) headers.set("Client", client);
    const userInfo = await app.request("/sso/user-info", { headers });
    const authz = await app.request("/sso/authz", { headers });
    expect(userInfo.status).toBe(400);
    expect(await userInfo.json()).toMatchObject({ code: CommonErrorCode.BadRequest, message: "非法请求" });
    expect(authz.status).toBe(401);
    expect(await authz.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "非法访问" });
  },
);

test("authz requires X-Forwarded-Uri", async () => {
  const { app } = fixture();
  const response = await app.request("/sso/authz", { headers: { Client: "gateway", Cookie: localCookie } });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "非法访问" });
});
