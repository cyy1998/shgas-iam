import type { AdminAuditContext, createAdminAuditWriter } from "@backend/directory/admin/audit";
import type { UserFacts } from "@backend/directory/user/facts";
import type { LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import type { SubjectAccessRevocationSummary } from "@backend/identity/subject-access";
import type { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import { SystemLogEvent } from "@backend/platform/runtime/logger";
import type { AfterCommitLoggerPort } from "@backend/platform/unit-of-work";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import {
  AdminLoginRestrictionCause,
  type AdminLoginRestrictionReleaseInput,
  type AdminLoginRestrictionReleaseResult,
  AdminLoginRestrictionTriggerMethod,
  type AdminSessionActorContext,
  type AdminSessionRevokeInput,
  type AdminSessionRevokeResult,
} from "./admin-schema";
import {
  buildAdminLoginRestrictionReleaseAudit,
  buildAdminSessionBatchRevokeAudit,
  buildAdminSessionRevokeAudit,
  buildAdminSessionRevokeUserAudit,
} from "./internal/audit";
import {
  AdminLoginStateAuditFailedAfterEffectError,
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "./internal/errors";

export { createAdminLifecycleRevocation, createAdminRootResolver } from "./internal/lifecycle";

type SessionRevocation = ReturnType<typeof createSubjectAccessSessionRevocation>;

export interface AdminSessionCommandDeps {
  recordAuditLog: ReturnType<typeof createAdminAuditWriter>["recordAuditLog"];
  revokePrincipalSession: SessionRevocation["revokePrincipalSession"];
  executeCapturedSessions?: SessionRevocation["executeCapturedSessions"];
  revokeUserSessions: SessionRevocation["revokeUserSessions"];
  getSessionManagementUserSummaries: UserFacts["getSessionManagementUserSummaries"];
  clearLoginState: LoginRestriction["clearLoginState"];
  logger: { error: AfterCommitLoggerPort["error"] };
}

export function createAdminSessionCommands(deps: AdminSessionCommandDeps) {
  async function rejectProtectedRevoke(audit: AuditLogInput): Promise<never> {
    try {
      await deps.recordAuditLog(audit);
    } catch (cause) {
      throw new AdminLoginStateAuditFailedError(cause);
    }
    throw new AdminSessionCurrentProtectedError();
  }

  async function recordMutationAudit(input: {
    audit: AuditLogInput;
    changed: boolean;
    effectMayHaveOccurred?: boolean;
    auditContext: AdminAuditContext;
    actorUserIdFallback: number | null;
    logFields: Record<string, unknown>;
  }) {
    try {
      await deps.recordAuditLog(input.audit);
    } catch (cause) {
      if (!input.changed && !input.effectMayHaveOccurred) throw new AdminLoginStateAuditFailedError(cause);
      deps.logger.error(
        {
          event: SystemLogEvent.AdminLoginStateAuditFailedAfterEffect,
          sourceApp: "iam-admin-api",
          requestId: input.auditContext.requestId ?? null,
          traceId: input.auditContext.traceId ?? null,
          actorUserId: input.auditContext.actorUserId ?? input.actorUserIdFallback,
          ...input.logFields,
          changed: input.changed,
          ...(input.effectMayHaveOccurred ? { effectMayHaveOccurred: true } : {}),
          err: cause,
        },
        "admin login state audit failed after effect",
      );
      throw new AdminLoginStateAuditFailedAfterEffectError(cause);
    }
  }

  async function revokeSessions(
    input: AdminSessionRevokeInput,
    actor: AdminSessionActorContext,
    auditContext: AdminAuditContext,
  ): Promise<AdminSessionRevokeResult> {
    const currentPrincipalSessionId = actor.principalSessionId?.trim() || null;

    if (input.target.type === "captured") {
      if (!currentPrincipalSessionId) {
        return await rejectProtectedRevoke(
          buildAdminSessionBatchRevokeAudit(
            {
              outcome: "failure",
              result: emptySessionRevokeResult("session"),
              currentPrincipalSessionProtected: true,
            },
            auditContext,
          ),
        );
      }
      if (!deps.executeCapturedSessions) throw new AdminLoginStateUnavailableError();

      let summary: SubjectAccessRevocationSummary;
      try {
        summary = await deps.executeCapturedSessions(input.target.targets, currentPrincipalSessionId);
      } catch (cause) {
        throw new AdminLoginStateUnavailableError(cause);
      }
      const result = toSessionRevokeResult(summary, "session");
      await recordMutationAudit({
        audit: buildAdminSessionBatchRevokeAudit(
          {
            outcome:
              "sessions" in result.result && (result.result.sessions.failed > 0 || result.result.sessions.unknown > 0)
                ? "failure"
                : "success",
            result,
          },
          auditContext,
        ),
        changed: result.changed,
        effectMayHaveOccurred: "sessions" in result.result && result.result.sessions.unknown > 0,
        auditContext,
        actorUserIdFallback: actor.actorUserId,
        logFields: {
          targetScope: "captured",
          ...("sessions" in result.result ? { sessions: result.result.sessions } : {}),
        },
      });
      return result;
    }

    if (input.target.type === "user") {
      const isCurrentUser = input.target.userId === actor.actorUserId;
      const exceptPrincipalSessionId = isCurrentUser ? currentPrincipalSessionId : undefined;
      if (exceptPrincipalSessionId === null) {
        const result = emptySessionRevokeResult("user");
        return rejectProtectedRevoke(
          buildAdminSessionRevokeUserAudit(
            {
              userId: input.target.userId,
              outcome: "failure",
              result,
              currentPrincipalSessionProtected: true,
            },
            auditContext,
          ),
        );
      }

      const [targetUser] = await deps.getSessionManagementUserSummaries([input.target.userId]);
      if (targetUser === undefined) {
        const result = emptySessionRevokeResult("user");
        await recordMutationAudit({
          audit: buildAdminSessionRevokeUserAudit(
            {
              userId: input.target.userId,
              outcome: "success",
              result,
            },
            auditContext,
          ),
          changed: false,
          auditContext,
          actorUserIdFallback: actor.actorUserId,
          logFields: {
            targetScope: result.result.scope,
            targetUserId: input.target.userId,
            sessions: result.result.sessions,
          },
        });
        return result;
      }

      let summary: SubjectAccessRevocationSummary;
      try {
        summary = await deps.revokeUserSessions({ subjectId: targetUser.subjectIdentifier }, "admin_revoke", {
          exceptPrincipalSessionId,
        });
      } catch (cause) {
        throw new AdminLoginStateUnavailableError(cause);
      }
      const result = toSessionRevokeResult(summary, "user", exceptPrincipalSessionId !== undefined);
      await recordMutationAudit({
        audit: buildAdminSessionRevokeUserAudit(
          {
            userId: input.target.userId,
            outcome:
              "sessions" in result.result && (result.result.sessions.failed > 0 || result.result.sessions.unknown > 0)
                ? "failure"
                : "success",
            result,
          },
          auditContext,
        ),
        changed: result.changed,
        effectMayHaveOccurred: "sessions" in result.result && result.result.sessions.unknown > 0,
        auditContext,
        actorUserIdFallback: actor.actorUserId,
        logFields: {
          targetScope: result.result.scope,
          targetUserId: input.target.userId,
          sessions: result.result.sessions,
        },
      });
      return result;
    }

    if (currentPrincipalSessionId === null || input.target.principalSessionId === currentPrincipalSessionId) {
      const result = emptySessionRevokeResult("session");
      return rejectProtectedRevoke(
        buildAdminSessionRevokeAudit(
          {
            principalSessionId: input.target.principalSessionId,
            outcome: "failure",
            result,
            currentPrincipalSessionProtected: true,
          },
          auditContext,
        ),
      );
    }

    let summary: SubjectAccessRevocationSummary;
    try {
      summary = await deps.revokePrincipalSession(input.target.principalSessionId, "admin_revoke");
    } catch (cause) {
      throw new AdminLoginStateUnavailableError(cause);
    }
    const result = toSessionRevokeResult(summary, "session");
    await recordMutationAudit({
      audit: buildAdminSessionRevokeAudit(
        {
          principalSessionId: input.target.principalSessionId,
          outcome:
            "sessions" in result.result && (result.result.sessions.failed > 0 || result.result.sessions.unknown > 0)
              ? "failure"
              : "success",
          result,
        },
        auditContext,
      ),
      changed: result.changed,
      effectMayHaveOccurred: "sessions" in result.result && result.result.sessions.unknown > 0,
      auditContext,
      actorUserIdFallback: actor.actorUserId,
      logFields: {
        targetScope: result.result.scope,
        targetPrincipalSessionId: input.target.principalSessionId,
        sessions: result.result.sessions,
      },
    });
    return result;
  }

  async function releaseLoginRestriction(
    input: AdminLoginRestrictionReleaseInput,
    auditContext: AdminAuditContext,
  ): Promise<AdminLoginRestrictionReleaseResult> {
    let transition: Awaited<ReturnType<typeof deps.clearLoginState>>;
    try {
      transition = await deps.clearLoginState(input.userId);
    } catch (cause) {
      throw new AdminLoginStateUnavailableError(cause);
    }
    const result: AdminLoginRestrictionReleaseResult = {
      changed: transition.changed,
      result: { failureStateCleared: transition.failureStateCleared },
    };

    await recordMutationAudit({
      audit: buildAdminLoginRestrictionReleaseAudit(
        {
          userId: input.userId,
          outcome: "success",
          result,
          triggerMethod: transition.restriction?.triggerMethod ?? null,
        },
        auditContext,
      ),
      changed: result.changed,
      auditContext,
      actorUserIdFallback: null,
      logFields: {
        targetScope: "login_restriction",
        targetUserId: input.userId,
        cause: transition.restriction?.cause ?? AdminLoginRestrictionCause.TooManyLoginFailures,
        triggerMethod: transition.restriction?.triggerMethod ?? AdminLoginRestrictionTriggerMethod.Unknown,
        failureStateCleared: result.result.failureStateCleared,
      },
    });

    return result;
  }

  async function resetPasswordSessionEffect(input: { userId: number; auditContext?: AdminAuditContext }) {
    if (input.auditContext?.actorUserId === undefined || input.auditContext.actorUserId === null)
      throw new Error("Password reset actor is required");
    const effect = await revokeSessions(
      { target: { type: "user", userId: input.userId } },
      {
        actorUserId: input.auditContext.actorUserId,
        principalSessionId: input.auditContext.principalSessionId ?? null,
      },
      input.auditContext,
    );
    if (!("sessions" in effect.result)) throw new Error("Session effect was not confirmed");
    return effect.result.sessions;
  }

  return { releaseLoginRestriction, resetPasswordSessionEffect, revokeSessions };
}

export type AdminSessionCommands = Omit<ReturnType<typeof createAdminSessionCommands>, "resetPasswordSessionEffect">;

function emptySessionRevokeResult(scope: AdminSessionRevokeResult["result"]["scope"]): AdminSessionRevokeResult {
  return toSessionRevokeResult(
    { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [], unfinished: [] },
    scope,
  );
}

function toSessionRevokeResult(
  summary: SubjectAccessRevocationSummary,
  scope: AdminSessionRevokeResult["result"]["scope"],
  currentPrincipalSessionExcluded = false,
): AdminSessionRevokeResult {
  return {
    changed: summary.userSessionsTerminated > 0 || summary.clientSessionsTerminated > 0,
    result: {
      scope,
      generation: "unified",
      currentPrincipalSessionExcluded:
        currentPrincipalSessionExcluded || summary.results.some((result) => result.status === "excluded"),
      sessions: {
        userSessionsTerminated: summary.userSessionsTerminated,
        clientSessionsTerminated: summary.clientSessionsTerminated,
        excluded: summary.results.filter((result) => result.status === "excluded").length,
        failed: summary.results.filter((result) => result.status === "failed").length,
        unknown: summary.results.filter((result) => result.status === "unknown").length,
      },
      batch: { results: summary.results, unfinished: summary.unfinished },
      artifactCleanup: { attempted: 0, succeeded: 0, failed: 0 },
    },
  };
}
