import { defineAdminApiMutationOperation, defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { getAdminAuthorizationContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { resolveAdminAuditContext } from "@admin-api/services/audit/audit.context";
import type { SessionManagementService } from "@admin-api/services/session-management/session-management.service";
import { AuthzUnauthorizedError } from "@iam/runtime/errors";
import type { Context } from "hono";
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
  sessionManagementService: Pick<
    SessionManagementService,
    "listLoginRestrictions" | "listSessions" | "releaseLoginRestriction" | "revokeSessions"
  >;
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

    handler: async (input, context) => {
      const result = await deps.sessionManagementService.listSessions(
        {
          pageNum: input.pageNum,
          pageSize: input.pageSize,
          userId: input.conditions.userId,
          kind: input.conditions.kind,
          userSessionId: input.conditions.userSessionId,
        },
        getServerActor(context?.hono),
      );
      const { policy, actor } = getAdminAuthorizationContext(context.hono);
      const decision = await policy.decideOperation({
        actor,
        operationId: "admin.sessionManagement.revokeSessions",
      });
      return SessionManagementSessionListResultVoSchema.parse({
        ...toSessionManagementSessionListResultVo(result),
        allowedActions: { revoke: decision.allowed },
      });
    },
  });

  const revokeSessions = defineAdminApiMutationOperation({
    operationId: "admin.sessionManagement.revokeSessions",
    input: SessionManagementRevokeSessionsInputSchema,

    handler: async (input, context) => {
      const actor = getServerActor(context?.hono);
      const result = await deps.sessionManagementService.revokeSessions(
        input,
        actor,
        resolveAdminAuditContext(context),
      );
      return toSessionManagementRevokeSessionsResultVo(result);
    },
  });

  const releaseLoginRestriction = defineAdminApiMutationOperation({
    operationId: "admin.sessionManagement.releaseLoginRestriction",
    input: SessionManagementReleaseLoginRestrictionInputSchema,

    handler: async (input, context) => {
      const result = await deps.sessionManagementService.releaseLoginRestriction(
        input,
        resolveAdminAuditContext(context),
      );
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

function getServerActor(context: Context | undefined) {
  const actorUserId = context?.get("userId");
  const principalSessionId = context?.get("principalSessionId");
  if (typeof actorUserId !== "number" || !Number.isSafeInteger(actorUserId) || actorUserId <= 0) {
    throw new AuthzUnauthorizedError("未登录");
  }
  return {
    actorUserId,
    principalSessionId: typeof principalSessionId === "string" && principalSessionId.trim() ? principalSessionId : null,
  };
}
