import { DirectoryErrorCode } from "@iam/contracts-directory";
import { expect, it } from "vitest";
import { classifySessionManagementError, formatRevokeSummary, formatSessionUser } from "../session-management";

it("reports terminated sessions and only mentions the current session when it was excluded", () => {
  const sessions = { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 0 };
  expect(formatRevokeSummary(sessions)).toBe("已终止 1 个用户会话、2 个应用会话。");
  expect(formatRevokeSummary({ ...sessions, excluded: 1 })).toBe(
    "已终止 1 个用户会话、2 个应用会话。已保留当前管理会话。",
  );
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
