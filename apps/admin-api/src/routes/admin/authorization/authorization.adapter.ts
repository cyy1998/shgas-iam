import { defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { getAdminAuthorizationContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import type { AdminRouteHandler } from "@admin-api/types/lib";
import { z } from "zod";
import type * as routes from "./authorization.routes";

export function createAdminAuthorizationAdapter() {
  const capabilitySummary = defineAdminApiQueryOperation({
    operationId: "admin.authorization.capabilitySummary",
    input: z.object({}),
    restInput: () => ({}),
    handler: async (_input, context) => {
      const { actor, policy } = getAdminAuthorizationContext(context.hono);
      return await policy.getCapabilitySummary(actor);
    },
  });

  return {
    authorizationAdminRouter: router({
      capabilitySummary: capabilitySummary.toTRPC(),
    }),
    capabilitySummary: capabilitySummary.toHandler<AdminRouteHandler<typeof routes.capabilitySummary>>(),
  };
}

export type AdminAuthorizationAdapter = ReturnType<typeof createAdminAuthorizationAdapter>;
