import type { AdminAuditContext } from "@backend/directory/admin/audit";
import { type SessionKernel, SessionStorageError } from "@backend/identity/session-kernel";
import type { SubjectAccessRevocationSummary } from "@backend/identity/subject-access";
import { type SubjectAccessOperation, SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import type { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import { AdminLoginStateUnavailableError } from "./errors";

/** Lifecycle callbacks must not mistake a fulfilled batch with unknown effects for completion. */
export function createAdminLifecycleRevocation(
  revocation: ReturnType<typeof createSubjectAccessSessionRevocation>,
  logger: { error: (fields: Record<string, unknown>, message: string) => void },
) {
  function confirmed(summary: SubjectAccessRevocationSummary) {
    if (summary.unfinished.length > 0) {
      logger.error(
        {
          userSessionsTerminated: summary.userSessionsTerminated,
          clientSessionsTerminated: summary.clientSessionsTerminated,
          failed: summary.results.filter((result) => result.status === "failed").length,
          unknown: summary.results.filter((result) => result.status === "unknown").length,
        },
        "Session termination requires an explicit retry",
      );
      throw new AdminLoginStateUnavailableError();
    }
    return summary;
  }
  type UserInput = {
    userId: number;
    subjectIdentifier: string;
    reason: "user_disabled" | "user_deleted" | "admin_revoke";
    onlySubjectAccessTransitionId?: string;
    exceptPrincipalSessionId?: string;
    auditContext?: AdminAuditContext;
  };
  return {
    async revokeUserSessions(input: UserInput) {
      return confirmed(
        await revocation.revokeUserSessions({ subjectId: input.subjectIdentifier }, input.reason, input),
      );
    },
    async prepareUserSessionRevocation(input: UserInput) {
      let prepared: Awaited<ReturnType<typeof revocation.prepareUserSessionRevocation>> | undefined;
      try {
        prepared = await revocation.prepareUserSessionRevocation({ subjectId: input.subjectIdentifier });
      } catch (error) {
        try {
          logger.error(
            { errorName: error instanceof Error ? error.name : "Error" },
            "Session revocation preparation failed; only the callback generation can be selected",
          );
        } catch {
          /* Diagnostics cannot prevent the authoritative account mutation. */
        }
      }
      const plan = prepared;
      return {
        async revoke(options: { onlySubjectAccessTransitionId?: string }) {
          if (plan) return confirmed(await plan.revoke(input.reason, options));
          if (options.onlySubjectAccessTransitionId !== undefined) {
            return confirmed(
              await revocation.revokeUserSessions({ subjectId: input.subjectIdentifier }, input.reason, options),
            );
          }
          return confirmed(await revocation.executeCapturedSessions([]));
        },
      };
    },
    async revokeClientSessions(clientCode: string) {
      return confirmed(await revocation.revokeClientSessions(clientCode));
    },
  };
}

export function createAdminRootResolver(kernel: SessionKernel<SubjectAccessOperation>) {
  return async (token: string, operation: SubjectAccessOperation) => {
    try {
      const result = await kernel.forOperation(operation).resolveUserSession(token);
      if (result.status === "corrupt") throw new SubjectAccessUnavailableError();
      return result.status === "resolved" ? result.value.userSession : null;
    } catch (error) {
      if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
      throw error;
    }
  };
}
