import { toRestriction } from "@backend/identity/login-restriction/login-restriction";
import { clearLoginStateInTx } from "@backend/identity/login-restriction/postgres-login-restriction-store";
import type { SessionKernel } from "@backend/identity/session-kernel";
import {
  revokeClientSession,
  revokeUserSession,
  revokeUserSessionsExcept,
} from "@backend/identity/session-kernel/postgres";
import { resolvePermittedRootSession, type SubjectAccessOperation } from "@backend/identity/subject-access";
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
    const root = await resolvePermittedRootSession(kernel.forOperation(operation), operation, token);
    return root?.userSession ?? null;
  };
}

async function revokeTarget(db: SqlSession, target: AdminSessionRevokeInput["target"], exceptSessionId?: string) {
  switch (target.type) {
    case "session":
      return revokeUserSession(db, target.principalSessionId, "admin_revoke");
    case "clientSession":
      return { userSessionsTerminated: 0, ...(await revokeClientSession(db, target.clientSessionId, "admin_revoke")) };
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
  async function audited<T>(
    context: AdminAuditContext,
    command: (db: SqlSession) => Promise<{ result: T; audit: AuditLogInput }>,
  ) {
    try {
      return await uow.transaction(
        async ({ db }) => {
          const { result, audit } = await command(db);
          try {
            await createAdminAuditWriter(createAuditRepository(db)).recordAuditLog(audit);
          } catch (cause) {
            throw new AdminLoginStateAuditFailedError(cause);
          }
          return result;
        },
        { observability: pickObservabilityContext(context) },
      );
    } catch (cause) {
      if (cause instanceof AdminLoginStateAuditFailedError) throw cause;
      throw new AdminLoginStateUnavailableError(cause);
    }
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
