import { expect, mock, test } from "bun:test";
import type { CapturedSession } from "@backend/identity/session-kernel";
import type { AdminAuditContext } from "@backend/platform/runtime/audit";
import { UserStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import { type AdminSessionCommandDeps, createAdminSessionCommands } from "../admin-commands";
import {
  type AdminSessionInventoryItem,
  type AdminSessionQueryDeps,
  createAdminSessionQueries,
} from "../admin-queries";
import type { AdminSessionRevokeInput } from "../admin-schema";
import {
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "../internal/errors";

function unexpectedTestCall(): never {
  throw new Error("Unexpected call to a test dependency");
}

const actor = { actorUserId: 7, principalSessionId: "current" };
const auditContext: AdminAuditContext = { actorType: "admin", actorUserId: 7, requestId: "audit-request" };
const firstPage = { pageNum: 1, pageSize: 20 };
const subjectIdentifier = "00000000-0000-4000-8000-000000000007";
const currentUser = {
  id: 7,
  subjectIdentifier,
  username: "alice",
  name: "Alice",
  status: UserStatus.Enable,
  isDelete: false,
};
const principalTarget = { target: { type: "session", principalSessionId: "target" } } satisfies AdminSessionRevokeInput;
const captured = {
  kind: "clientSession",
  id: "00000000-0000-4000-8000-000000000042",
  instance: "10000000-0000-4000-8000-000000000042",
  userSessionId: "20000000-0000-4000-8000-000000000042",
  subjectIdentifier,
  clientId: "client",
} satisfies CapturedSession;
const batchTarget = { target: { type: "captured", targets: [captured] } } satisfies AdminSessionRevokeInput;
const emptyCounts = { userSessionsTerminated: 0, clientSessionsTerminated: 0, excluded: 0, failed: 0, unknown: 0 };

function fixture(overrides: Partial<AdminSessionCommandDeps & AdminSessionQueryDeps> = {}) {
  const recordAuditLog = mock(async (_event: AuditLogInput) => {});
  const error = mock();
  const revokePrincipalSession = mock(unexpectedTestCall);
  const revokeUserSessions = mock(unexpectedTestCall);
  const deps = {
    recordAuditLog,
    revokePrincipalSession,
    revokeUserSessions,
    listPrincipalSessions: unexpectedTestCall,
    listRestrictions: unexpectedTestCall,
    clearLoginState: unexpectedTestCall,
    getSessionManagementUserSummaries: async () => [currentUser],
    getSessionManagementUserSummariesBySubjectIdentifiers: async () => [currentUser],
    logger: { error },
    ...overrides,
  };
  const service = { ...createAdminSessionCommands(deps), ...createAdminSessionQueries(deps) };
  return { service, recordAuditLog, error, revokePrincipalSession, revokeUserSessions };
}

function session(principalSessionId = "current", properties: Partial<AdminSessionInventoryItem> = {}) {
  return {
    principalSessionId,
    principal: { subjectId: subjectIdentifier },
    authTime: 100,
    expiresAt: 200,
    amr: ["pwd"],
    ...properties,
  };
}

test("pages application sessions within the requested root and returns only public fields", async () => {
  const listPrincipalSessions = mock(async () => ({
    total: 30,
    items: [
      {
        ...session("current", {
          amr: ["pwd", "sms", "custom", "pwd"],
          origin: { ip: "203.0.113.7", userAgent: "iPhone MicroMessenger/8.0.0" },
        }),
        externalTokenLookupHash: "internal-hash",
      },
    ],
  }));
  const { service } = fixture({ listPrincipalSessions });
  const result = await service.listSessions(
    { pageNum: 2, pageSize: 20, userId: 7, kind: "clientSession", userSessionId: captured.userSessionId },
    actor,
  );
  expect(listPrincipalSessions).toHaveBeenCalledWith({
    offset: 20,
    limit: 20,
    kind: "clientSession",
    userSessionId: captured.userSessionId,
    subjectIdentifier,
  });
  expect(result).toEqual({
    result: [
      {
        principalSessionId: "current",
        user: { id: 7, subjectId: subjectIdentifier, username: "alice", name: "Alice", accountStatus: "normal" },
        authMethods: ["password", "mobile", "unknown"],
        authTime: 100,
        expiresAt: 200,
        origin: { ip: "203.0.113.7", deviceType: "mobile", operatingSystem: "ios", browser: "wechat" },
        isCurrentSession: true,
        isCurrentUser: true,
      },
    ],
    total: 30,
    pageNum: 2,
    pageSize: 20,
    pages: 2,
  });
});

test("preserves inventory order at equal expiry and reduces origin to coarse families", async () => {
  const origins = [
    ["Windows Chrome/126.0 Edg/126.0", "desktop", "windows", "edge"],
    ["Macintosh Safari/605.1.15", "desktop", "macos", "safari"],
    ["Linux Android Mobile Chrome/126.0", "mobile", "android", "chrome"],
    ["Linux Android Tablet Chrome/126.0", "tablet", "android", "chrome"],
    ["X11 Linux Firefox/127.0", "desktop", "linux", "firefox"],
    ["curl/8.8.0", "unknown", "unknown", "other"],
  ] as const;
  const items = origins.map(([userAgent], i) => session(`ps-${i}`, { amr: ["oa", "wechat"], origin: { userAgent } }));
  const { service } = fixture({ listPrincipalSessions: async () => ({ items, total: items.length }) });
  const page = await service.listSessions(firstPage, actor);
  expect(page.result.map((item) => item.principalSessionId)).toEqual(items.map((item) => item.principalSessionId));
  expect(page.result.map((item) => item.authMethods)).toEqual(items.map(() => ["oa", "wechat"]));
  expect(page.result.map((item) => item.origin)).toEqual(
    origins.map(([, deviceType, operatingSystem, browser]) => ({ ip: null, deviceType, operatingSystem, browser })),
  );
});

test("propagates a failed user-summary lookup instead of inventing an unknown user", async () => {
  const failure = new Error("database unavailable");
  const { service } = fixture({
    listPrincipalSessions: async () => ({ items: [session()], total: 1 }),
    getSessionManagementUserSummaries: unexpectedTestCall,
    getSessionManagementUserSummariesBySubjectIdentifiers: async () => {
      throw failure;
    },
  });
  expect(await captureRejection(service.listSessions(firstPage, actor))).toBe(failure);
});

test.each([
  {
    input: { target: { type: "session", principalSessionId: "current" } },
    policyActor: actor,
    action: "admin.session.revoke",
    target: { targetType: "principal_session", targetCode: "current" },
  },
  {
    input: { target: { type: "user", userId: 7 } },
    policyActor: { ...actor, principalSessionId: null },
    action: "admin.session.revoke_user",
    target: { targetType: "user", targetId: 7 },
  },
] as const)("audits a protected $target.targetType revoke before calling Session Kernel", async (example) => {
  const { service, recordAuditLog, revokePrincipalSession, revokeUserSessions } = fixture();
  expect(
    await captureRejection(service.revokeSessions(example.input, example.policyActor, auditContext)),
  ).toBeInstanceOf(AdminSessionCurrentProtectedError);
  expect(revokePrincipalSession).not.toHaveBeenCalled();
  expect(revokeUserSessions).not.toHaveBeenCalled();
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      ...example.target,
      action: example.action,
      outcome: "failure",
      requestId: "audit-request",
      details: expect.objectContaining({
        changed: false,
        currentPrincipalSessionProtected: true,
        sessions: emptyCounts,
      }),
    }),
  );
});

test("protects the current session even when the rejection audit fails", async () => {
  const cause = new Error("audit unavailable");
  const { service, revokePrincipalSession } = fixture({
    recordAuditLog: async () => {
      throw cause;
    },
  });
  const input = { target: { type: "session", principalSessionId: actor.principalSessionId } } as const;
  const failure = await captureRejection(service.revokeSessions(input, actor, auditContext));
  expect(failure).toBeInstanceOf(AdminLoginStateAuditFailedError);
  expect(revokePrincipalSession).not.toHaveBeenCalled();
});

test.each(["unknown", "failed"] as const)(
  "returns captured %s and its retry target after audit failure",
  async (status) => {
    const executeCapturedSessions = mock(async () => ({
      userSessionsTerminated: 0,
      clientSessionsTerminated: 0,
      results: [{ status, target: captured }],
      unfinished: [captured],
    }));
    const cause = new Error("audit unavailable");
    const recordAuditLog = mock(async () => {
      throw cause;
    });
    const { service, error } = fixture({ executeCapturedSessions, recordAuditLog });
    const result = await service.revokeSessions(batchTarget, actor, auditContext);
    const sessions = { ...emptyCounts, [status]: 1 };
    expect(result).toMatchObject({
      changed: false,
      result: { sessions, batch: { results: [{ status, target: captured }], unfinished: [captured] } },
    });
    expect(recordAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: "failure", details: expect.objectContaining({ changed: false, sessions }) }),
    );
    expect(executeCapturedSessions).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({
        event: "admin.login_state.audit_fallback",
        auditAction: "admin.session.revoke",
        auditOutcome: "failure",
        actorUserId: 7,
        requestId: "audit-request",
        traceId: null,
        changed: false,
        targetScope: "captured",
        sessions,
        err: cause,
      }),
      "admin login state audit write failed",
    );
  },
);

test("returns the confirmed revocation after an audit write failure", async () => {
  const revokePrincipalSession = mock(async () => ({
    userSessionsTerminated: 1,
    clientSessionsTerminated: 1,
    results: [],
    unfinished: [],
  }));
  const cause = new Error("audit unavailable");
  const { service, error } = fixture({
    revokePrincipalSession,
    recordAuditLog: async () => {
      throw cause;
    },
  });
  const result = await service.revokeSessions(principalTarget, actor, auditContext);
  expect(result).toMatchObject({
    changed: true,
    result: { sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 1 } },
  });
  expect(revokePrincipalSession).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: "audit-request", targetPrincipalSessionId: "target", changed: true }),
    "admin login state audit write failed",
  );
});

test("returns the login restriction release after an audit write failure", async () => {
  const clearLoginState = mock(
    async (): ReturnType<AdminSessionCommandDeps["clearLoginState"]> => ({
      changed: true,
      failureStateCleared: true,
      restriction: null,
    }),
  );
  const cause = new Error("audit unavailable");
  const { service, error } = fixture({
    clearLoginState,
    recordAuditLog: async () => {
      throw cause;
    },
  });
  const traceId = "11111111111111111111111111111111";
  const result = await service.releaseLoginRestriction({ userId: 7 }, { ...auditContext, traceId });
  expect(result).toEqual({ changed: true, result: { failureStateCleared: true } });
  expect(clearLoginState).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({
      event: "admin.login_state.audit_fallback",
      auditAction: "admin.login_restriction.release",
      actorUserId: 7,
      requestId: "audit-request",
      traceId,
      changed: true,
      targetUserId: 7,
      failureStateCleared: true,
      err: cause,
    }),
    "admin login state audit write failed",
  );
});

test("reports captured control unavailable when the deployment has no batch executor", async () => {
  const { service, recordAuditLog } = fixture();
  const failure = await captureRejection(service.revokeSessions(batchTarget, actor, auditContext));
  expect(failure).toBeInstanceOf(AdminLoginStateUnavailableError);
  expect(recordAuditLog).not.toHaveBeenCalled();
});

test.each(["session inventory", "session control", "restriction inventory", "restriction release"] as const)(
  "maps unavailable %s to 503 without recording an effect",
  async (operation) => {
    const cause = new Error("redis unavailable");
    const unavailable = async () => {
      throw cause;
    };
    const { service, recordAuditLog } = fixture({
      listPrincipalSessions: unavailable,
      revokePrincipalSession: unavailable,
      listRestrictions: unavailable,
      clearLoginState: unavailable,
    });
    const commands = {
      "session inventory": () => service.listSessions(firstPage, actor),
      "session control": () => service.revokeSessions(principalTarget, actor, auditContext),
      "restriction inventory": () => service.listLoginRestrictions(firstPage),
      "restriction release": () => service.releaseLoginRestriction({ userId: 7 }, auditContext),
    };
    expect(await captureRejection(commands[operation]())).toMatchObject({ httpStatus: 503, cause });
    expect(recordAuditLog).not.toHaveBeenCalled();
  },
);

test("an unchanged restriction release audits the unknown trigger", async () => {
  const { service, recordAuditLog } = fixture({
    clearLoginState: async () => ({ changed: false, failureStateCleared: true, restriction: null }),
  });
  expect(await service.releaseLoginRestriction({ userId: 7 }, auditContext)).toEqual({
    changed: false,
    result: { failureStateCleared: true },
  });
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({
      action: "admin.login_restriction.release",
      outcome: "success",
      targetId: 7,
      details: expect.objectContaining({ triggerMethod: "unknown", changed: false, failureStateCleared: true }),
    }),
  );
});
