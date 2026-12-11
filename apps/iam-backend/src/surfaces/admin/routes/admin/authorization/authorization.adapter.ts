import { defineAdminApiQueryOperation } from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { z } from "zod";

export function createAdminAuthorizationAdapter() {
  const capabilitySummary = defineAdminApiQueryOperation({
    operationId: "admin.authorization.capabilitySummary",
    input: z.object({}),

    handler: (_input, { authorization }) => authorization.capabilitySummary(),
  });

  return {
    authorizationAdminRouter: router({
      capabilitySummary: capabilitySummary.toTRPC(),
    }),
  };
}

export type AdminAuthorizationAdapter = ReturnType<typeof createAdminAuthorizationAdapter>;
