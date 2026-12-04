import { type AdminUserQueryDeps, createAdminUserQueries } from "@backend/directory/user/admin-queries";
import type { UserFacts } from "@backend/directory/user/facts";
import { type AdminUserCommandDeps, createAdminUserCommands } from "@backend/identity/account-lifecycle/admin-commands";
import { createAdminAccountQueries } from "@backend/identity/account-lifecycle/admin-queries";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { SessionStorageError } from "@backend/identity/session-kernel";
import type {
  SubjectAccessOperation,
  SubjectAccessOperationBarrierPort,
  SubjectAccessRevocationSummary,
} from "@backend/identity/subject-access";
import { SubjectAccessUnavailableError } from "@backend/identity/subject-access";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import type { CreateAdminRootAuthenticationHandlersDeps } from "@backend/surfaces/admin/middlewares/authentication.handler";
import { createAdminRootAuthenticationHandlers } from "@backend/surfaces/admin/middlewares/authentication.handler";
import { createSessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import type { AdminSessionManagementServiceDeps } from "@backend/surfaces/admin/services/session-management/session-management.port";
import { createSessionManagementService } from "@backend/surfaces/admin/services/session-management/session-management.service";
import { createAdminLifecycleRevocation } from "./session/session-lifecycle";

export interface RootSecurityCompositionOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  barrier: SubjectAccessOperationBarrierPort;
  user: Omit<AdminUserCommandDeps, "sessionRevocation" | "resetPasswordSessionEffect"> &
    AdminUserQueryDeps & {
      userRepository: Pick<UserFacts, "getUserBySubjectIdentifierForPermittedAdmin">;
    };
  sessions: Omit<AdminSessionManagementServiceDeps, "control" | "userControl" | "inventory">;
  config: CreateAdminRootAuthenticationHandlersDeps["config"];
}

/** Candidate management consumers share the same root generation as authentication. */
export function createRootSecurityComposition(options: RootSecurityCompositionOptions) {
  const { operations, revocation } = createSubjectAccessRuntime(options.kernel, options.barrier);
  const lifecycleRevocation = createAdminLifecycleRevocation(revocation, options.sessions.logger);
  function managementSummary(sessions: SubjectAccessRevocationSummary) {
    return { sessions };
  }
  const sessionManagement = createSessionManagementService({
    ...options.sessions,
    control: {
      revokePrincipalSession: async (id, reason) =>
        managementSummary(await revocation.revokePrincipalSession(id, reason)),
      executeCapturedSessions: async (targets, exclude) =>
        managementSummary(await revocation.executeCapturedSessions(targets, exclude)),
    },
    inventory: {
      async listPrincipalSessions(input) {
        return await operations.run(async (operation) => {
          const page = await options.kernel.forOperation(operation).listSessions({
            kind: input.kind ?? "userSession",
            subjectIdentifier: input.subjectIdentifier,
            userSessionId: input.userSessionId,
            offset: input.offset,
            limit: input.limit,
          });
          return {
            total: page.total,
            items: page.records.map((record) => ({
              principalSessionId: record.userSessionId,
              principal: { subjectId: record.subjectIdentifier },
              authTime: record.kind === "userSession" ? record.authTime : record.authorizedAt,
              amr: record.kind === "userSession" ? record.amr : [],
              expiresAt: record.expiresAt,
              ...(record.kind === "userSession" && record.origin ? { origin: record.origin } : {}),
              record: {
                kind: record.kind,
                identity: {
                  kind: record.kind,
                  id: record.kind === "userSession" ? record.userSessionId : record.clientSessionId,
                  instance: record.instance,
                  userSessionId: record.userSessionId,
                  subjectIdentifier: record.subjectIdentifier,
                  ...(record.kind === "clientSession" ? { clientId: record.clientId } : {}),
                },
                ...(record.kind === "clientSession" ? { clientId: record.clientId, protocol: record.protocol } : {}),
              },
            })),
          };
        });
      },
    },
    userControl: {
      revokeUserSessions: async (input) =>
        managementSummary(
          await revocation.revokeUserSessions({ subjectId: input.subjectIdentifier }, input.reason, {
            exceptPrincipalSessionId: input.exceptPrincipalSessionId,
          }),
        ),
    },
  });
  const userCommands = createAdminUserCommands({
    ...options.user,
    sessionRevocation: lifecycleRevocation,
    async resetPasswordSessionEffect(input) {
      if (input.auditContext?.actorUserId === undefined || input.auditContext.actorUserId === null)
        throw new Error("Password reset actor is required");
      const effect = await sessionManagement.revokeSessions(
        { target: { type: "user", userId: input.userId } },
        {
          actorUserId: input.auditContext.actorUserId,
          principalSessionId: input.auditContext.principalSessionId ?? null,
        },
        input.auditContext,
      );
      if (!("sessions" in effect.result)) throw new Error("Session effect was not confirmed");
      return effect.result.sessions;
    },
  });
  const userQueries = createAdminUserQueries(options.user);
  const accountQueries = createAdminAccountQueries({
    getUserDetailForAdmin: userQueries.getUserDetailForAdmin,
    getUserBySubjectIdentifierForPermittedAdmin:
      options.user.userRepository.getUserBySubjectIdentifierForPermittedAdmin,
  });
  const user = { ...userQueries, ...userCommands };
  const authentication = createAdminRootAuthenticationHandlers({
    subjectAccess: operations,
    userService: accountQueries,
    config: options.config,
    async resolveRoot(token, operation) {
      try {
        const result = await options.kernel.forOperation(operation).resolveUserSession(token);
        if (result.status === "corrupt") throw new SubjectAccessUnavailableError();
        return result.status === "resolved" ? result.value.userSession : null;
      } catch (error) {
        if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
        throw error;
      }
    },
  });
  return {
    authentication,
    operations,
    revocation,
    lifecycleRevocation,
    sessionManagement,
    user,
    sessionManagementAdapter: createSessionManagementAdapter({ sessionManagementService: sessionManagement }),
    userAdapter: createUserAdapter({ userService: user, random: options.user.random }),
  };
}
