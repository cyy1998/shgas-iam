import { defineAdminApiQueryOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { resolveAdminCapabilitySummaryForContext } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { z } from "zod";

export function createAdminAuthorizationAdapter() {
  const capabilitySummary = defineAdminApiQueryOperation({
    operationId: "admin.authorization.capabilitySummary",
    input: z.object({}),

    handler: async (_input, context) => {
      return await resolveAdminCapabilitySummaryForContext(context.hono);
    },
  });

  return {
    authorizationAdminRouter: router({
      capabilitySummary: capabilitySummary.toTRPC(),
    }),
  };
}

export type AdminAuthorizationAdapter = ReturnType<typeof createAdminAuthorizationAdapter>;
