import { defineAdminApiQueryOperation } from "@admin-api/lib/admin-api-adapter";
import { router } from "@admin-api/lib/trpc";
import { getAdminAuthorizationContext } from "@admin-api/services/admin-authorization/admin-authorization.context";
import { z } from "zod";

export function createAdminAuthorizationAdapter() {
  const capabilitySummary = defineAdminApiQueryOperation({
    operationId: "admin.authorization.capabilitySummary",
    input: z.object({}),

    handler: async (_input, context) => {
      const { actor, policy } = getAdminAuthorizationContext(context.hono);
      return await policy.getCapabilitySummary(actor);
    },
  });

  return {
    authorizationAdminRouter: router({
      capabilitySummary: capabilitySummary.toTRPC(),
    }),
  };
}

export type AdminAuthorizationAdapter = ReturnType<typeof createAdminAuthorizationAdapter>;
