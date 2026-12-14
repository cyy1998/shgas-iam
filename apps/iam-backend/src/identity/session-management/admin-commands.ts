import { toRestriction } from "@backend/identity/login-restriction/login-restriction";
import { clearLoginStateInTx } from "@backend/identity/login-restriction/postgres-login-restriction-store";
import {
  type CapturedSession,
  type RevocationResult,
  type SessionKernel,
  SessionStorageError,
} from "@backend/identity/session-kernel";
import {
  resolveClientSessionForUse,
  resolveUserSessionById,
  revokeClientSession,
  revokeUserSession,
  revokeUserSessionsExcept,
} from "@backend/identity/session-kernel/postgres";
import {
  type SubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import type { SourceUnitOfWork, SqlSession } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { type AdminAuditContext, createAdminAuditWriter } from "@backend/platform/runtime/audit";
import { pickObservabilityContext } from "@backend/platform/runtime/observability";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import type {
  AdminLoginRestrictionReleaseInput,
  AdminLoginRestrictionReleaseResult,
  AdminSessionActorContext,
  AdminSessionRevokeInput,
  AdminSessionRevokeResult,
} from "./admin-schema";
import {
  buildAdminLoginRestrictionReleaseAudit,
  buildAdminSessionBatchRevokeAudit,
  buildAdminSessionRevokeAudit,
  buildAdminSessionRevokeUserAudit,
} from "./internal/audit";
import {
  AdminLoginStateAuditFailedError,
  AdminLoginStateUnavailableError,
  AdminSessionCurrentProtectedError,
} from "./internal/errors";

export function createAdminRootResolver(kernel: SessionKernel<SubjectAccessOperation>) {
  return async (token: string, operation: SubjectAccessOperation) => {
    try {
      const result = await kernel.forOperation(operation).resolveUserSession(token);
      if (result.status === "user_disabled" || result.status === "version_stale")
        throw new SubjectAccessOperationDeniedError(
          result.status === "user_disabled" ? "user_disabled" : "session_generation_stale",
        );
      if (result.status !== "resolved") return null;
      await operation.acquireForSession(result.value);
      return result.value.userSession;
    } catch (error) {
      if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError(error);
      throw error;
    }
  };
}

type Summary = { userSessionsTerminated: number; clientSessionsTerminated: number; results: RevocationResult[] };
function emptySummary(): Summary {
  return { userSessionsTerminated: 0, clientSessionsTerminated: 0, results: [] };
}

async function revokeCaptured(db: SqlSession, targets: CapturedSession[], current: string) {
  const summary = emptySummary();
  const seen = new Set<string>();
  async function revoke(target: CapturedSession): Promise<RevocationResult["status"]> {
    if (target.id !== target.instance) return "replaced";
    if (target.kind === "userSession") {
      if (target.id === current) return "excluded";
      const root = await resolveUserSessionById(db, target.id);
      if (root.status === "terminated") return "already_terminated";
      if (root.status === "expired") return "expired";
      if (root.status !== "resolved") return "missing";
      if (target.userSessionId !== target.id || root.value.subjectIdentifier !== target.subjectIdentifier)
        return "replaced";
      const counts = await revokeUserSession(db, target.id, "admin_revoke");
      summary.userSessionsTerminated += counts.userSessionsTerminated;
      summary.clientSessionsTerminated += counts.clientSessionsTerminated;
      return counts.userSessionsTerminated ? "terminated" : "already_terminated";
    }
    if (!target.clientId) return "replaced";
    const related = await resolveClientSessionForUse(db, {
      clientSessionId: target.id,
      userSessionId: target.userSessionId,
      clientCode: target.clientId,
    });
    if (!related) return "missing";
    if (related.userSession.subjectIdentifier !== target.subjectIdentifier) return "replaced";
    const counts = await revokeClientSession(db, target.id);
    summary.clientSessionsTerminated += counts.clientSessionsTerminated;
    return counts.clientSessionsTerminated ? "terminated" : "already_terminated";
  }
  for (const target of targets) {
    const key = [target.kind, target.id, target.instance].join(":");
    if (seen.has(key)) continue;
    seen.add(key);
    summary.results.push({ target, status: await revoke(target) });
  }
  return summary;
}

export interface AdminSessionCommandDeps {
  uow: SourceUnitOfWork;
}
export function createAdminSessionCommands({ uow }: AdminSessionCommandDeps) {
  function audited<T>(
    context: AdminAuditContext,
    command: (db: SqlSession) => Promise<{ result: T; audit: AuditLogInput }>,
  ) {
    return uow.transaction(
      async ({ db }) => {
        const { result, audit } = await command(db).catch((cause: unknown) => {
          throw new AdminLoginStateUnavailableError(cause);
        });
        try {
          await createAdminAuditWriter(createAuditRepository(db)).recordAuditLog(audit);
        } catch (cause) {
          throw new AdminLoginStateAuditFailedError(cause);
        }
        return result;
      },
      { observability: pickObservabilityContext(context) },
    );
  }
  async function revokeSessions(
    { target }: AdminSessionRevokeInput,
    actor: AdminSessionActorContext,
    auditContext: AdminAuditContext,
  ) {
    const current = actor.principalSessionId?.trim();
    const self = target.type === "user" && target.userId === actor.actorUserId;
    const protectedSession =
      target.type === "session"
        ? !current || current === target.principalSessionId
        : !current && (target.type === "captured" || self);
    const response = await audited(auditContext, async (db) => {
      let summary = emptySummary();
      if (!protectedSession) {
        if (target.type === "captured" && current) summary = await revokeCaptured(db, target.targets, current);
        else if (target.type === "session")
          Object.assign(summary, await revokeUserSession(db, target.principalSessionId, "admin_revoke"));
        else if (target.type === "user") {
          const counts = await revokeUserSessionsExcept(db, target.userId, self ? current : undefined, "admin_revoke", {
            revokeExcludedChildren: self,
          });
          summary = { ...counts, results: [] };
        }
      }
      const result = toSessionRevokeResult(
        summary,
        target.type === "user" ? "user" : "session",
        self && !protectedSession,
      );
      const fields = {
        result,
        outcome: protectedSession ? ("failure" as const) : ("success" as const),
        currentPrincipalSessionProtected: protectedSession,
      };
      const audit =
        target.type === "captured"
          ? buildAdminSessionBatchRevokeAudit(fields, auditContext)
          : target.type === "user"
            ? buildAdminSessionRevokeUserAudit({ ...fields, userId: target.userId }, auditContext)
            : buildAdminSessionRevokeAudit({ ...fields, principalSessionId: target.principalSessionId }, auditContext);
      return { result, audit };
    });
    if (protectedSession) throw new AdminSessionCurrentProtectedError();
    return response;
  }
  async function releaseLoginRestriction(
    { userId }: AdminLoginRestrictionReleaseInput,
    auditContext: AdminAuditContext,
  ) {
    return audited(auditContext, async (db) => {
      const transition = await clearLoginStateInTx(db, userId);
      const result: AdminLoginRestrictionReleaseResult = {
        changed: transition.changed,
        result: { failureStateCleared: true },
      };
      return {
        result,
        audit: buildAdminLoginRestrictionReleaseAudit(
          {
            userId,
            outcome: "success",
            result,
            triggerMethod: toRestriction(transition.restriction)?.triggerMethod ?? null,
          },
          auditContext,
        ),
      };
    });
  }
  return { releaseLoginRestriction, revokeSessions };
}
export type AdminSessionCommands = ReturnType<typeof createAdminSessionCommands>;

function toSessionRevokeResult(
  summary: Summary,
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
        excluded: currentPrincipalSessionExcluded
          ? 1
          : summary.results.filter((result) => result.status === "excluded").length,
        failed: summary.results.filter((result) => result.status === "failed").length,
        unknown: summary.results.filter((result) => result.status === "unknown").length,
      },
      batch: { results: summary.results, unfinished: [] },
      artifactCleanup: { attempted: 0, succeeded: 0, failed: 0 },
    },
  };
}
