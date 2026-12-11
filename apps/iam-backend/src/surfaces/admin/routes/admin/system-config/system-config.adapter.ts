import type { createSystemConfigAdmin } from "@backend/directory/system-config/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { UpdateSystemConfigSectionInputSchema } from "@iam/contracts-directory";
import { z } from "zod";

export function createSystemConfigAdapter(systemConfigAdmin: ReturnType<typeof createSystemConfigAdmin>) {
  const list = defineAdminApiQueryOperation({
    operationId: "admin.systemConfig.list",
    input: z.strictObject({}),
    handler: () => systemConfigAdmin.listSections(),
  });
  const update = defineAdminApiMutationOperation({
    operationId: "admin.systemConfig.update",
    input: UpdateSystemConfigSectionInputSchema,
    handler: (input, { auditContext }) => systemConfigAdmin.updateSection(input, auditContext),
  });

  return router({ list: list.toTRPC(), update: update.toTRPC() });
}
