import { expect, mock, test } from "bun:test";
import type { CapturedSession } from "@backend/identity/session-kernel";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { UserStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import {
  AdminLoginStateAuditFailedAfterEffectError,
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "../session-management.error";
import type { AdminSessionInventoryItem, AdminSessionManagementServiceDeps } from "../session-management.port";
import { createSessionManagementService } from "../session-management.service";
import type { AdminSessionRevokeInput } from "../session-management.type";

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

function fixture(overrides: Partial<AdminSessionManagementServiceDeps> = {}) {
  const recordAuditLog = mock(async (_event: AuditLogInput) => {});
  const error = mock();
  const revokePrincipalSession = mock(unexpectedTestCall);
  const revokeUserSessions = mock(unexpectedTestCall);
  const service = createSessionManagementService({
    audit: { recordAuditLog },
    control: { revokePrincipalSession },
    userControl: { revokeUserSessions },
    inventory: { listPrincipalSessions: unexpectedTestCall },
    loginRestrictions: { listRestrictions: unexpectedTestCall, clearLoginState: unexpectedTestCall },
    users: {
      getSessionManagementUserSummaries: async () => [currentUser],
      getSessionManagementUserSummariesBySubjectIdentifiers: async () => [currentUser],
    },
    logger: { error },
    ...overrides,
  });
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
  const { service } = fixture({ inventory: { listPrincipalSessions } });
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
  const { service } = fixture({ inventory: { listPrincipalSessions: async () => ({ items, total: items.length }) } });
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
    inventory: { listPrincipalSessions: async () => ({ items: [session()], total: 1 }) },
    users: {
      getSessionManagementUserSummaries: unexpectedTestCall,
      getSessionManagementUserSummariesBySubjectIdentifiers: async () => {
        throw failure;
      },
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

test.each([
  ["unknown", AdminLoginStateAuditFailedAfterEffectError],
  ["failed", AdminLoginStateAuditFailedError],
] as const)("classifies captured %s separately after an audit failure", async (status, ExpectedError) => {
  const executeCapturedSessions = mock(async () => ({
    sessions: {
      userSessionsTerminated: 0,
      clientSessionsTerminated: 0,
      results: [{ status, target: captured }],
      unfinished: [captured],
    },
  }));
  const cause = new Error("audit unavailable");
  const recordAuditLog = mock(async () => {
    throw cause;
  });
  const { service, error } = fixture({
    control: { revokePrincipalSession: unexpectedTestCall, executeCapturedSessions },
    audit: { recordAuditLog },
  });
  const failure = await captureRejection(service.revokeSessions(batchTarget, actor, auditContext));
  expect(failure).toBeInstanceOf(ExpectedError);
  expect(failure).toMatchObject({ cause, httpStatus: 500 });
  const sessions = { ...emptyCounts, [status]: 1 };
  expect(recordAuditLog).toHaveBeenCalledWith(
    expect.objectContaining({ outcome: "failure", details: expect.objectContaining({ changed: false, sessions }) }),
  );
  expect(executeCapturedSessions).toHaveBeenCalledTimes(1);
  if (status === "unknown") {
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ targetScope: "captured", effectMayHaveOccurred: true, sessions }),
      "admin login state audit failed after effect",
    );
  } else {
    expect(error).not.toHaveBeenCalled();
  }
});

test("reports audit failure after confirmed revocation without repeating the effect", async () => {
  const revokePrincipalSession = mock(async () => ({
    sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 1, results: [], unfinished: [] },
  }));
  const cause = new Error("audit unavailable");
  const { service, error } = fixture({
    control: { revokePrincipalSession },
    audit: {
      recordAuditLog: async () => {
        throw cause;
      },
    },
  });
  expect(await captureRejection(service.revokeSessions(principalTarget, actor, auditContext))).toMatchObject({
    code: "ADMIN_LOGIN_STATE_AUDIT_FAILED_AFTER_EFFECT",
    cause,
  });
  expect(revokePrincipalSession).toHaveBeenCalledTimes(1);
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ requestId: "audit-request", targetPrincipalSessionId: "target", changed: true }),
    "admin login state audit failed after effect",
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
      inventory: { listPrincipalSessions: unavailable },
      control: { revokePrincipalSession: unavailable },
      loginRestrictions: { listRestrictions: unavailable, clearLoginState: unavailable },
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
    loginRestrictions: {
      listRestrictions: unexpectedTestCall,
      clearLoginState: async () => ({ changed: false, failureStateCleared: true, restriction: null }),
    },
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
