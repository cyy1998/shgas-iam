import { toRestriction } from "@backend/identity/login-restriction/login-restriction";
import { clearLoginStateInTx } from "@backend/identity/login-restriction/postgres-login-restriction-store";
import { type SessionKernel, SessionStorageError } from "@backend/identity/session-kernel";
import {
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
import { buildAdminLoginRestrictionReleaseAudit, buildAdminSessionRevokeAudit } from "./internal/audit";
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

async function revokeTarget(db: SqlSession, target: AdminSessionRevokeInput["target"], exceptSessionId?: string) {
  switch (target.type) {
    case "session":
      return revokeUserSession(db, target.principalSessionId, "admin_revoke");
    case "clientSession":
      return { userSessionsTerminated: 0, ...(await revokeClientSession(db, target.clientSessionId)) };
    case "user":
      return revokeUserSessionsExcept(db, target.userId, exceptSessionId, "admin_revoke", {
        revokeExcludedChildren: true,
      });
  }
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
      target.type === "user"
        ? self && !current
        : !current || (target.type === "session" && current.toLowerCase() === target.principalSessionId.toLowerCase());
    const response = await audited(auditContext, async (db) => {
      const counts = protectedSession
        ? { userSessionsTerminated: 0, clientSessionsTerminated: 0 }
        : await revokeTarget(db, target, self ? current : undefined);
      const excluded = self && !protectedSession;
      const result: AdminSessionRevokeResult = {
        changed: counts.userSessionsTerminated > 0 || counts.clientSessionsTerminated > 0,
        result: {
          scope: target.type === "user" ? "user" : "session",
          currentPrincipalSessionExcluded: excluded,
          sessions: { ...counts, excluded: excluded ? 1 : 0 },
        },
      };
      const audit = buildAdminSessionRevokeAudit({ target, result, protectedSession }, auditContext);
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
