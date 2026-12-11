import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { type ClientSession, createSessionKernel, type UserSession } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  encodeSubjectAccessContext,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { createCustomSsoComposition } from "@backend/surfaces/sso/bootstrap";
import { ClientSsoProtocol, ClientStatus, CommonErrorCode, SubjectClaim } from "@iam/contracts-core";
import { Hono } from "hono";
import pino from "pino";

const subjectIdentifier = "00000000-0000-4000-8000-000000001001";
const rootId = "00000000-0000-4000-8000-000000001002";
const localId = "00000000-0000-4000-8000-000000001003";
const subjectName = "已发布姓名";
const rootCookie = "global_session=root-token";
const localCookie = "local_gateway_session=local-token";
const headersWithBothCookies = { Cookie: `${rootCookie}; ${localCookie}` };

function digest(token: string) {
  return createHash("sha256").update(token).digest("hex");
}

function fixture(options: { failAccessAfterRead?: boolean; disableIam?: boolean; omitFacts?: boolean } = {}) {
  const session = {
    version: 1,
    state: "active",
    subjectIdentifier,
    subjectContext: encodeSubjectAccessContext({ version: 1, subjectIdentifier, accessVersion: 1 }),
    createdAt: 1000,
    expiresAt: 61_000,
    userSessionId: rootId,
  } as const;
  const userSession: UserSession = { ...session, kind: "userSession", instance: rootId, authTime: 1000, amr: ["pwd"] };
  const clientSession: ClientSession = {
    ...session,
    kind: "clientSession",
    instance: localId,
    clientSessionId: localId,
    parentInstance: rootId,
    clientId: "gateway",
    protocol: "custom_sso",
    authorizedAt: 1000,
  };
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: {
      async eval(_script, _keys, _prefix, input) {
        const command = JSON.parse(String(input));
        const value =
          command.action === "resolveUser" && command.digest === digest("root-token")
            ? userSession
            : command.action === "resolveClient" && command.id === localId
              ? { userSession, clientSession }
              : undefined;
        return JSON.stringify({ status: value ? "resolved" : "missing", value, observedAt: 1000 });
      },
    },
    readSessionTtls: async () => ({ userSessionTtlSeconds: 60, clientSessionTtlSeconds: 60 }),
    assertOperationActive: requireSubjectAccessOperation,
  });
  let accessUnavailable = false;
  const operations = createSubjectAccessOperations({
    store: {
      async read() {
        if (accessUnavailable) throw new SubjectAccessUnavailableError();
        accessUnavailable = options.failAccessAfterRead ?? false;
        return { kind: "present", enabled: true, accessVersion: 1 };
      },
    },
  });
  const logger = pino({ level: "silent" });
  const { router } = createCustomSsoComposition({
    authorization: {
      kernel,
      clients: {
        async acquire(clientCode) {
          return {
            kind: "present",
            value: {
              clientCode,
              clientName: clientCode,
              status: clientCode === "iam" && options.disableIam ? ClientStatus.Disable : ClientStatus.Enable,
              ssoEnabled: true,
              ssoConfig: {
                protocol: ClientSsoProtocol.CustomSso,
                callbackEndpoints: ["https://app.example/callback"],
                validRedirectUrls: ["https://app.example/"],
                subjectClaims: [SubjectClaim.SubjectIdentifier, SubjectClaim.ProfileName],
              },
              admissionEnabled: false,
              admissionFilter: null,
            },
          };
        },
      },
      redis: {
        async eval(_script, _keys, key) {
          if (key !== `delivery:custom-sso:v1:token:${digest("local-token")}`) return null;
          return [
            JSON.stringify({
              version: 2,
              protocol: "custom_sso",
              tokenId: localId,
              clientCode: "gateway",
              userSessionId: rootId,
              clientSessionId: localId,
              userSessionInstance: rootId,
              clientSessionInstance: localId,
              issuedAt: 1000,
              expiresAt: 61_000,
            }),
            1000,
          ];
        },
      },
      namespace: "delivery",
      codeTtlSeconds: 30,
      continuationTtlSeconds: 60,
      admission: {
        evaluate: () => {
          throw new Error("Unexpected admission check");
        },
      },
    },
    access: { credentials: { authenticate: async () => null }, tokenTtlSeconds: 60 },
    subjectFacts: {
      async read() {
        if (options.omitFacts) return null;
        return {
          subjectIdentifier,
          sourceVersion: "1",
          profile: { username: "published", name: subjectName, phone: "13800000000" },
          employments: [],
        };
      },
    },
    operations,
    logger,
    loginEndpoint: "https://iam.example/portal/login",
    retryAfterSeconds: 7,
    cookieSecure: true,
    trustProxy: false,
    listEnabledSsoRedirectTargets: async () => [],
  });
  return new Hono().onError(createErrorHandler(logger)).route("/sso", router);
}

test.each(["iam", "gateway"])(
  "user-info prefers the %s cookie and projects after the Subject Access store becomes unavailable",
  async (Client) => {
    const app = fixture({ failAccessAfterRead: true });
    const headers = { ...headersWithBothCookies, Client, Authorization: "stale-header" };
    const response = await app.request("/sso/user-info", { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      data: { version: 5, subjectIdentifier, profile: { name: subjectName } },
    });

    const next = await app.request("/sso/user-info", { headers });
    expect(next.status).toBe(503);
    expect(await next.json()).toMatchObject({ code: CommonErrorCode.SubjectAccessUnavailable });
    expect(next.headers.get("Retry-After")).toBe("7");
    expect(next.headers.getSetCookie()).toEqual([]);
  },
);

test("authz uses the raw Authorization header when only the IAM root cookie is present", async () => {
  const app = fixture();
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
});

test("authz ignores the IAM root cookie even when Client is iam", async () => {
  const response = await fixture().request("/sso/authz", {
    headers: { Client: "iam", "X-Forwarded-Uri": "/work", Cookie: rootCookie },
  });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "未登录" });
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each([
  ["iam", "global_session", "root-token"],
  ["gateway", "local_gateway_session", "local-token"],
])(
  "user-info clears only the invalid %s cookie even with a valid Authorization header",
  async (Client, name, Authorization) => {
    const response = await fixture().request("/sso/user-info", {
      headers: { Client, Cookie: `${name}=expired`, Authorization },
    });
    expect(response.status).toBe(401);
    expect(response.headers.getSetCookie()).toEqual([
      `${name}=; Max-Age=0; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax`,
    ]);
  },
);

test("user-info preserves the IAM root cookie when IAM client delivery is disabled", async () => {
  const response = await fixture({ disableIam: true }).request("/sso/user-info", {
    headers: { Client: "iam", Cookie: rootCookie },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each(["user-info", "authz"])("%s preserves the cookie when the token belongs to another client", async (route) => {
  const response = await fixture().request(`/sso/${route}`, {
    headers: { Client: "other", Cookie: "local_other_session=local-token", "X-Forwarded-Uri": "/work" },
  });
  expect(response.status).toBe(401);
  expect(response.headers.getSetCookie()).toEqual([]);
});

test.each(["user-info", "authz"])(
  "%s reports missing published facts as retryable and keeps the session",
  async (route) => {
    const response = await fixture({ omitFacts: true }).request(`/sso/${route}`, {
      headers: { ...headersWithBothCookies, Client: "gateway", "X-Forwarded-Uri": "/work" },
    });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ code: CommonErrorCode.SubjectProjectionNotReady });
    expect(response.headers.get("Retry-After")).toBe("7");
    expect(response.headers.getSetCookie()).toEqual([]);
  },
);

test.each([undefined, "%GG", "a".repeat(65)])(
  "user-info and authz reject invalid Client %s with their own response contracts",
  async (client) => {
    const app = fixture();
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
  const response = await fixture().request("/sso/authz", { headers: { Client: "gateway", Cookie: localCookie } });
  expect(response.status).toBe(401);
  expect(await response.json()).toMatchObject({ code: CommonErrorCode.Unauthorized, message: "非法访问" });
});
