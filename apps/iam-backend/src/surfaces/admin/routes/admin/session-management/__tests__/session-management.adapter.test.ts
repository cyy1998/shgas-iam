import { expect, mock, spyOn, test } from "bun:test";
import { createErrorHandler } from "@backend/platform/http/middlewares/error-handler";
import { getAdminOperationId } from "@backend/surfaces/admin/lib/admin-api-adapter";
import {
  AdminLoginStateAuditFailedAfterEffectError,
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "@backend/surfaces/admin/services/session-management/session-management.error";
import {
  addTestAdminAuthorizationMiddleware,
  testAdminAuthorizationPolicy,
} from "@backend/surfaces/admin/testing/admin-authorization";
import {
  mountAdminRpc,
  readAdminError,
  readAdminResult,
  requestAdminMutation,
  requestAdminQuery,
} from "@backend/surfaces/admin/testing/admin-rpc";
import { CommonErrorCode } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { Hono } from "hono";
import { type CreateSessionManagementAdapterDeps, createSessionManagementAdapter } from "../session-management.adapter";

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
  mountAdminRpc(app, { sessionManagement: adapter.sessionManagementAdminRouter });
  const query = (procedure: string, data: object) =>
    requestAdminQuery(app, `admin.sessionManagement.${procedure}`, data);
  const mutate = (procedure: string, data: object) =>
    requestAdminMutation(app, `admin.sessionManagement.${procedure}`, data);

  return { adapter, query, mutate, revokeSessions, releaseLoginRestriction, listSessions, listLoginRestrictions };
}

test("propagates the revoke operation ID and server actor through tRPC", async () => {
  const { adapter, mutate, revokeSessions } = fixture();
  const operationId = "admin.sessionManagement.revokeSessions";
  expect(getAdminOperationId(adapter.sessionManagementAdminRouter.revokeSessions)).toBe(operationId);
  using authorize = spyOn(testAdminAuthorizationPolicy, "assertOperationAllowed");
  const request = { target };
  const response = await mutate("revokeSessions", request);
  expect(response.status).toBe(200);
  expect(await readAdminResult(response)).toEqual(revokeResult);
  expect(authorize.mock.calls.map(([input]) => input.operationId)).toEqual([operationId]);
  expect(revokeSessions.mock.calls).toEqual([
    [request, actor, expect.objectContaining({ actorUserId: 7, actorUsername: "operator", method: "POST" })],
  ]);
});

test("projects the session and restriction compatibility fields and forwards search filters", async () => {
  const { query, listSessions, listLoginRestrictions } = fixture();
  const { lastActiveAt, userAgent, ...safeSession } = session;
  const { rawRestrictionValue, ...safeRestriction } = restriction;
  const conditions = { userId: 42, kind: "clientSession" as const, userSessionId: subjectId };
  const sessionResult = { ...page, result: [safeSession], allowedActions: { revoke: true } };
  const restrictionResult = { ...page, result: [safeRestriction] };
  const sessions = await query("listSessions", { conditions });
  const restrictions = await query("listLoginRestrictions", { conditions: { userId: 42 } });
  expect(await readAdminResult(sessions)).toEqual(sessionResult);
  expect(await readAdminResult(restrictions)).toEqual(restrictionResult);
  expect(listSessions.mock.calls).toEqual([[{ ...conditions, pageNum: 1, pageSize: 20 }, actor]]);
  expect(listLoginRestrictions.mock.calls).toEqual([[{ pageNum: 1, pageSize: 20, userId: 42 }]]);
});

test("passes a numeric user ID and audit context when releasing a restriction", async () => {
  const { mutate, releaseLoginRestriction } = fixture();
  const response = await mutate("releaseLoginRestriction", { userId: 42 });
  expect(await readAdminResult(response)).toEqual(releaseResult);
  expect(releaseLoginRestriction.mock.calls).toEqual([
    [{ userId: 42 }, expect.objectContaining({ actorUserId: 7, method: "POST" })],
  ]);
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
] as const)("maps session error %s safely over tRPC", async (error, serviceCode, status, rpcCode) => {
  const { mutate, revokeSessions, releaseLoginRestriction } = fixture();
  revokeSessions.mockRejectedValue(error);
  releaseLoginRestriction.mockRejectedValue(error);
  const responses = [await mutate("revokeSessions", { target })];
  if (status !== 409) responses.push(await mutate("releaseLoginRestriction", { userId: 42 }));
  for (const response of responses) {
    expect(response.status).toBe(status);
    const rpcError = await readAdminError(response);
    expect(rpcError).toMatchObject({ serviceCode, code: rpcCode, httpStatus: status });
    expect(JSON.stringify(rpcError)).not.toContain(privateFailure.message);
  }
});

test.each([
  { target, actorUserId: 999 },
  { target: { ...target, exceptPrincipalSessionId: "client-supplied" } },
  { target: { ...target, userId: "42" } },
  { target: { type: "captured", targets: [] } },
])("rejects a client-owned actor, exception or malformed target (%j)", async (input) => {
  const { mutate, revokeSessions } = fixture();
  expect((await mutate("revokeSessions", input)).status).toBe(400);
  expect(revokeSessions).not.toHaveBeenCalled();
});

test("fails closed without the authenticated server context", async () => {
  const { query, listSessions } = fixture(false);
  expect((await query("listSessions", {})).status).toBe(403);
  expect(listSessions).not.toHaveBeenCalled();
});
