import { expect, mock, spyOn, test } from "bun:test";
import { getAdminOperationId } from "@admin-api/lib/admin-api-adapter";
import {
  AdminLoginStateAuditFailedAfterEffectError,
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "@admin-api/services/session-management/session-management.error";
import { addTestAdminAuthorizationMiddleware, testAdminAuthorizationPolicy } from "@admin-api/test/admin-authorization";
import { createErrorHandler } from "@iam/api-core/middlewares";
import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { fetchRequestHandler } from "@trpc/server/adapters/fetch";
import { Hono } from "hono";
import { type CreateSessionManagementAdapterDeps, createSessionManagementAdapter } from "../session-management.adapter";
import { createSessionManagementRoute } from "../session-management.index";

const user = { id: 42, username: "alice", name: "Alice", accountStatus: "normal" as const };
const actor = { actorUserId: 7, principalSessionId: "ps-admin" };
const page = { pageNum: 1, pageSize: 20, total: 1, pages: 1 };
const target = { type: "user" as const, userId: 42 };
const revokeResult = {
  changed: true,
  result: {
    scope: "user" as const,
    generation: "unified" as const,
    currentPrincipalSessionExcluded: false,
    sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 0, failed: 0, unknown: 0 },
    artifactCleanup: { attempted: 0, succeeded: 0, failed: 0 },
  },
};
const releaseResult = { changed: false, result: { failureStateCleared: true as const } };
const restriction = {
  user,
  cause: "too_many_login_failures" as const,
  triggerMethod: "password" as const,
  restrictedUntil: 1_753_776_000_000,
  remainingSeconds: 20,
  rawRestrictionValue: "private",
};
const subjectId = "00000000-0000-4000-8000-000000000042";
const session = {
  principalSessionId: "ps-target",
  user: { ...user, subjectId },
  authMethods: ["password" as const],
  authTime: 1_753_689_600_000,
  expiresAt: 1_753_776_000_000,
  origin: null,
  isCurrentSession: false,
  isCurrentUser: false,
  lastActiveAt: 1_753_700_000_000,
  userAgent: "private",
};

type SessionService = CreateSessionManagementAdapterDeps["sessionManagementService"];

function fixture(authenticated = true) {
  const revokeSessions = mock<SessionService["revokeSessions"]>(async () => ({ ...revokeResult, internal: "private" }));
  const releaseLoginRestriction = mock<SessionService["releaseLoginRestriction"]>(async () => ({
    ...releaseResult,
    internal: "private",
  }));
  const listSessions = mock<SessionService["listSessions"]>(async () => ({ ...page, result: [session] }));
  const listLoginRestrictions = mock<SessionService["listLoginRestrictions"]>(async () => ({
    ...page,
    result: [restriction],
  }));
  const adapter = createSessionManagementAdapter({
    sessionManagementService: { revokeSessions, releaseLoginRestriction, listSessions, listLoginRestrictions },
  });
  const app = new Hono();
  if (authenticated) {
    addTestAdminAuthorizationMiddleware(app, ["iam:admin"], { userId: actor.actorUserId, username: "operator" });
    app.use("*", async (c, next) => {
      c.set("principalSessionId" as never, actor.principalSessionId as never);
      await next();
    });
  }
  app.onError(createErrorHandler({ info() {}, warn() {}, error() {} }));
  app.route("/admin", createSessionManagementRoute(adapter));
  app.all("/rpc/*", (c) =>
    fetchRequestHandler({
      endpoint: "/rpc",
      router: adapter.sessionManagementAdminRouter,
      req: c.req.raw,
      createContext: async () => ({ hono: c }),
    }),
  );

  function rest(path: string, data?: object) {
    return app.request(
      `/admin/session-management/${path}`,
      data
        ? {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(data),
          }
        : { method: "DELETE" },
    );
  }

  function rpc(procedure: string, data: object, query = false) {
    if (query) return app.request(`/rpc/${procedure}?${new URLSearchParams({ input: JSON.stringify(data) })}`);
    return app.request(`/rpc/${procedure}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  }

  return { adapter, rest, rpc, revokeSessions, releaseLoginRestriction, listSessions, listLoginRestrictions };
}

test("propagates the revoke operation ID and server actor through REST and tRPC", async () => {
  const { adapter, rest, rpc, revokeSessions } = fixture();
  const operationId = "admin.sessionManagement.revokeSessions";
  expect(getAdminOperationId(adapter.sessionsRevoke)).toBe(operationId);
  expect(getAdminOperationId(adapter.sessionManagementAdminRouter.revokeSessions)).toBe(operationId);

  using authorize = spyOn(testAdminAuthorizationPolicy, "assertOperationAllowed");
  const request = { target };
  const responses = [await rest("sessions/revoke", request), await rpc("revokeSessions", request)];
  expect(responses.map((res) => res.status)).toEqual([200, 200]);
  expect(await responses[0]?.json()).toMatchObject({ code: 200, data: revokeResult });
  expect(await responses[1]?.json()).toEqual({ result: { data: revokeResult } });
  expect(authorize.mock.calls.map(([input]) => input.operationId)).toEqual([operationId, operationId]);
  expect(revokeSessions.mock.calls).toEqual(
    ["POST", "POST"].map((method) => [
      request,
      actor,
      expect.objectContaining({ actorUserId: 7, actorUsername: "operator", method }),
    ]),
  );
});

test("projects the session and restriction compatibility fields and forwards search filters", async () => {
  const { rest, rpc, listSessions, listLoginRestrictions } = fixture();
  const { lastActiveAt, userAgent, ...safeSession } = session;
  const { rawRestrictionValue, ...safeRestriction } = restriction;
  const conditions = { userId: 42, kind: "clientSession" as const, userSessionId: subjectId };
  const sessionResult = { ...page, result: [safeSession], allowedActions: { revoke: true } };
  const restrictionResult = { ...page, result: [safeRestriction] };
  const restSessions = await rest("sessions/search", { conditions });
  const rpcSessions = await rpc("listSessions", { conditions }, true);
  const restRestrictions = await rest("login-restrictions/search", { conditions: { userId: 42 } });
  const rpcRestrictions = await rpc("listLoginRestrictions", { conditions: { userId: 42 } }, true);
  expect(await restSessions.json()).toEqual({ code: 200, data: sessionResult, message: "success" });
  expect(await rpcSessions.json()).toEqual({ result: { data: sessionResult } });
  expect(await restRestrictions.json()).toEqual({ code: 200, data: restrictionResult, message: "success" });
  expect(await rpcRestrictions.json()).toEqual({ result: { data: restrictionResult } });
  expect(listSessions.mock.calls).toEqual(
    Array.from({ length: 2 }, () => [{ ...conditions, pageNum: 1, pageSize: 20 }, actor]),
  );
  expect(listLoginRestrictions.mock.calls).toEqual(
    Array.from({ length: 2 }, () => [{ pageNum: 1, pageSize: 20, userId: 42 }]),
  );
});

test("maps a numeric REST path parameter into the same restriction release input as tRPC", async () => {
  const { rest, rpc, releaseLoginRestriction } = fixture();
  const response = await rest("login-restrictions/42");
  expect(await response.json()).toEqual({ code: 200, data: releaseResult, message: "success" });
  expect(await (await rpc("releaseLoginRestriction", { userId: 42 })).json()).toEqual({
    result: { data: releaseResult },
  });
  expect(releaseLoginRestriction.mock.calls).toEqual(
    ["DELETE", "POST"].map((method) => [{ userId: 42 }, expect.objectContaining({ actorUserId: 7, method })]),
  );
});

const privateFailure = new Error("private-provider-diagnostic");

test.each([
  [new AdminSessionCurrentProtectedError(), DirectoryErrorCode.AdminSessionCurrentProtected, 409, "CONFLICT"],
  [
    new AdminLoginStateUnavailableError(privateFailure),
    DirectoryErrorCode.AdminLoginStateUnavailable,
    503,
    "INTERNAL_SERVER_ERROR",
  ],
  [
    new AdminLoginStateAuditFailedAfterEffectError(privateFailure),
    DirectoryErrorCode.AdminLoginStateAuditFailedAfterEffect,
    500,
    "INTERNAL_SERVER_ERROR",
  ],
  [new AdminLoginStateAuditFailedError(privateFailure), CommonErrorCode.InternalError, 500, "INTERNAL_SERVER_ERROR"],
] as const)("maps session error %s safely through both transports", async (error, serviceCode, status, rpcCode) => {
  const { rest, rpc, revokeSessions, releaseLoginRestriction } = fixture();
  revokeSessions.mockRejectedValue(error);
  releaseLoginRestriction.mockRejectedValue(error);
  const body = { target };
  const pairs = [[await rest("sessions/revoke", body), await rpc("revokeSessions", body)]];
  if (status !== 409)
    pairs.push([await rest("login-restrictions/42"), await rpc("releaseLoginRestriction", { userId: 42 })]);
  for (const [restResponse, rpcResponse] of pairs) {
    expect(restResponse?.status).toBe(status);
    const restBody = await restResponse?.json();
    const rpcBody = await rpcResponse?.json();
    expect(restBody).toMatchObject({ code: serviceCode, data: null });
    expect(rpcBody).toMatchObject({ error: { data: { serviceCode, code: rpcCode, httpStatus: status } } });
    expect(JSON.stringify([restBody, rpcBody])).not.toContain(privateFailure.message);
  }
});

test.each([
  { target, actorUserId: 999 },
  { target: { ...target, exceptPrincipalSessionId: "client-supplied" } },
  { target: { ...target, userId: "42" } },
  { target: { type: "captured", targets: [] } },
])("rejects a client-owned actor, exception or malformed target (%j)", async (input) => {
  const { rest, rpc, revokeSessions } = fixture();
  expect((await rest("sessions/revoke", input)).status).toBe(422);
  expect((await rpc("revokeSessions", input)).status).toBe(400);
  expect(revokeSessions).not.toHaveBeenCalled();
});

test("fails closed without the authenticated server context", async () => {
  const { rest, rpc, listSessions } = fixture(false);
  expect((await rest("sessions/search", {})).status).toBe(403);
  expect((await rpc("listSessions", {}, true)).status).toBe(403);
  expect(listSessions).not.toHaveBeenCalled();
});
