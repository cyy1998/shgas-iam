import type { AdminSessionCommands, AdminSessionQueries } from "@backend/identity/session-management/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import {
  SessionManagementListLoginRestrictionsInputSchema,
  SessionManagementListSessionsInputSchema,
  SessionManagementReleaseLoginRestrictionInputSchema,
  SessionManagementRevokeSessionsInputSchema,
  SessionManagementSessionListResultVoSchema,
  toSessionManagementLoginRestrictionListResultVo,
  toSessionManagementReleaseLoginRestrictionResultVo,
  toSessionManagementRevokeSessionsResultVo,
  toSessionManagementSessionListResultVo,
} from "./session-management.schema";

export interface CreateSessionManagementAdapterDeps {
  sessionManagementService: AdminSessionCommands & AdminSessionQueries;
}

export function createSessionManagementAdapter(deps: CreateSessionManagementAdapterDeps) {
  const listLoginRestrictions = defineAdminApiQueryOperation({
    operationId: "admin.sessionManagement.listLoginRestrictions",
    input: SessionManagementListLoginRestrictionsInputSchema,

    handler: async (input) => {
      const result = await deps.sessionManagementService.listLoginRestrictions({
        pageNum: input.pageNum,
        pageSize: input.pageSize,
        userId: input.conditions.userId,
      });
      return toSessionManagementLoginRestrictionListResultVo(result);
    },
  });

  const listSessions = defineAdminApiQueryOperation({
    operationId: "admin.sessionManagement.listSessions",
    input: SessionManagementListSessionsInputSchema,

    handler: async (input, { actor, authorization }) => {
      const result = await deps.sessionManagementService.listSessions(
        {
          pageNum: input.pageNum,
          pageSize: input.pageSize,
          userId: input.conditions.userId,
          kind: input.conditions.kind,
          userSessionId: input.conditions.userSessionId,
        },
        { actorUserId: actor.userId, principalSessionId: actor.principalSessionId },
      );
      return SessionManagementSessionListResultVoSchema.parse({
        ...toSessionManagementSessionListResultVo(result),
        allowedActions: authorization.sessionManagementAllowedActions(),
      });
    },
  });

  const revokeSessions = defineAdminApiMutationOperation({
    operationId: "admin.sessionManagement.revokeSessions",
    input: SessionManagementRevokeSessionsInputSchema,

    handler: async (input, { actor, auditContext }) => {
      const result = await deps.sessionManagementService.revokeSessions(
        input,
        { actorUserId: actor.userId, principalSessionId: actor.principalSessionId },
        auditContext,
      );
      return toSessionManagementRevokeSessionsResultVo(result);
    },
  });

  const releaseLoginRestriction = defineAdminApiMutationOperation({
    operationId: "admin.sessionManagement.releaseLoginRestriction",
    input: SessionManagementReleaseLoginRestrictionInputSchema,

    handler: async (input, { auditContext }) => {
      const result = await deps.sessionManagementService.releaseLoginRestriction(input, auditContext);
      return toSessionManagementReleaseLoginRestrictionResultVo(result);
    },
  });

  const sessionManagementAdminRouter = router({
    listLoginRestrictions: listLoginRestrictions.toTRPC(),
    listSessions: listSessions.toTRPC(),
    releaseLoginRestriction: releaseLoginRestriction.toTRPC(),
    revokeSessions: revokeSessions.toTRPC(),
  });

  return {
    sessionManagementAdminRouter,
  };
}

export type SessionManagementAdapter = ReturnType<typeof createSessionManagementAdapter>;
