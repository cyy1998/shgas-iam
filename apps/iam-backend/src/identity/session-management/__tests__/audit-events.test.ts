import { describe, expect, test } from "bun:test";
import * as sessionManagementAudit from "../internal/audit";

describe("admin audit event builders", () => {
  test("builds a safe exact Principal Session revocation target", () => {
    const audit = sessionManagementAudit.buildAdminSessionRevokeAudit(
      {
        target: { type: "session", principalSessionId: "ps-target" },
        protectedSession: false,
        result: {
          changed: true,
          result: {
            scope: "session",
            currentPrincipalSessionExcluded: false,
            sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 0 },
          },
        },
      },
      {
        actorType: "admin",
        actorUserId: 7,
        principalSessionId: "ps-actor-must-not-be-persisted",
        requestId: "req-1",
        targetId: 999,
      },
    );

    expect(audit).toEqual({
      action: "admin.session.revoke",
      outcome: "success",
      actorType: "admin",
      actorUserId: 7,
      requestId: "req-1",
      targetType: "principal_session",
      targetCode: "ps-target",
      details: {
        scope: "session",
        changed: true,
        currentPrincipalSessionExcluded: false,
        sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 0 },
      },
    });
    expect(JSON.stringify(audit)).not.toContain("ps-actor-must-not-be-persisted");
  });

  test("builds a safe user-level Session Revocation target with only counts and exception state", () => {
    const audit = sessionManagementAudit.buildAdminSessionRevokeAudit(
      {
        target: { type: "user", userId: 42 },
        protectedSession: false,
        result: {
          changed: true,
          result: {
            scope: "user",
            currentPrincipalSessionExcluded: true,
            sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 1 },
          },
        },
      },
      {
        actorType: "admin",
        actorUserId: 42,
        principalSessionId: "ps-actor-must-not-be-persisted",
        requestId: "req-user-revoke",
        targetCode: "ps-target-must-not-be-persisted",
      },
    );

    expect(audit).toEqual({
      action: "admin.session.revoke_user",
      outcome: "success",
      actorType: "admin",
      actorUserId: 42,
      requestId: "req-user-revoke",
      targetType: "user",
      targetId: 42,
      details: {
        scope: "user",
        changed: true,
        currentPrincipalSessionExcluded: true,
        sessions: { userSessionsTerminated: 1, clientSessionsTerminated: 2, excluded: 1 },
      },
    });
    const persistedAudit = JSON.stringify(audit);
    expect(persistedAudit).not.toContain("ps-actor-must-not-be-persisted");
    expect(persistedAudit).not.toContain("ps-target-must-not-be-persisted");
    expect(persistedAudit).not.toMatch(/externalToken|lookup|hmac|metadata|cleanupRef|failures|userAgent|origin|error/);
  });
});
