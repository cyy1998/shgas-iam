import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import {
  classifySessionManagementError,
  formatSessionUser,
  reconcileSessionRevoke,
  sessionRevokeTarget,
} from "../session-management";

const sessions = { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 1, failed: 0, unknown: 0 };
const identity = { id: "client-a", instance: "original" };

it("revokes a single captured client instance or the whole root session as requested", () => {
  expect(sessionRevokeTarget("root", { kind: "clientSession", identity })).toEqual({
    type: "captured",
    targets: [identity],
  });
  expect(sessionRevokeTarget("root", { kind: "userSession", identity: { id: "root" } })).toEqual({
    type: "session",
    principalSessionId: "root",
  });
});

it("only retries the exact unfinished instances returned by a batch", () => {
  const summary = reconcileSessionRevoke({
    changed: true,
    result: {
      sessions: { ...sessions, unknown: 1 },
      batch: {
        results: [{ status: "replaced" }, { status: "unknown" }, { status: "expired" }],
        unfinished: [identity],
      },
    },
  });
  expect(summary.type).toBe("warning");
  expect(summary.retryTarget).toEqual({ type: "captured", targets: [{ id: "client-a", instance: "original" }] });
  expect(summary.text).toContain("缺失/过期 1 项，原已终止 0 项，替换保留 1 项");
  expect(summary.text).toContain("结果未知 1 项");
  expect(
    reconcileSessionRevoke({ changed: true, result: { sessions, batch: { results: [], unfinished: [] } } }),
  ).toMatchObject({
    type: "success",
    retryTarget: undefined,
  });
});

it("does not invent retry targets for cleanup failures or uncertain single revocations", () => {
  const cleanup = reconcileSessionRevoke({
    changed: true,
    result: { sessions, artifactCleanup: { attempted: 3, succeeded: 2, failed: 1 } },
  });
  expect(cleanup).toMatchObject({ type: "warning", retryTarget: undefined });
  const single = reconcileSessionRevoke({ changed: false, result: { sessions: { ...sessions, failed: 1 } } });
  expect(single.retryTarget).toBeUndefined();
  expect(single.text).toContain("请刷新后明确发起新操作");
  expect(reconcileSessionRevoke({ changed: false, result: { sessions } }).type).toBe("info");
});

it("limits current session protection to revocation and uses safe fallback labels", () => {
  const code = DirectoryErrorCode.AdminSessionCurrentProtected;
  expect(classifySessionManagementError("revokeSessions", code).kind).toBe("current-session-protected");
  expect(classifySessionManagementError("releaseLoginRestriction", code).kind).toBe("request-failed");
  expect(classifySessionManagementError("listSessions", DirectoryErrorCode.AdminLoginStateUnavailable).kind).toBe(
    "login-state-unavailable",
  );
  expect(formatSessionUser({ name: null, username: null })).toBe("未知用户 (无用户名)");
});
