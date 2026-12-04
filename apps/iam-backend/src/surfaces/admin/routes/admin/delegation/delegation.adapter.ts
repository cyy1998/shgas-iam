import type { DelegationService } from "@backend/directory/delegation";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { getAdminAuditActor, getAdminAuditRequestContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { DelegationSearchSchema, DelegationUpdateSchema } from "@iam/contracts-core/delegation";
import { z } from "zod";
import {
  AdminDelegationCreateSchema,
  DelegationClientOptionSchema,
  DelegationOrganizationOptionSchema,
  DelegationSelectorQuerySchema,
  DelegationUserOptionSchema,
  toAdminDelegationVo,
} from "./delegation.schema";

export function createDelegationAdapter(deps: { delegationService: DelegationService }) {
  const scope = { kind: "all" } as const;
  const search = defineAdminApiQueryOperation({
    operationId: "admin.delegation.search",
    input: DelegationSearchSchema,

    handler: async (input) => (await deps.delegationService.search(input, scope)).map(toAdminDelegationVo),
  });
  const create = defineAdminApiMutationOperation({
    operationId: "admin.delegation.create",
    input: AdminDelegationCreateSchema,

    handler: async (input, { hono }) => {
      const outcome = await deps.delegationService.create(input, scope, {
        actionPrefix: "admin",
        actor: getAdminAuditActor(hono),
        requestContext: getAdminAuditRequestContext(hono),
      });
      return { ...outcome, result: toAdminDelegationVo(outcome.result) };
    },
  });
  const update = defineAdminApiMutationOperation({
    operationId: "admin.delegation.update",
    input: z.object({ id: z.number().int().positive(), data: DelegationUpdateSchema }).strict(),

    handler: async ({ id, data }, { hono }) => {
      const outcome = await deps.delegationService.update(id, data, scope, {
        actionPrefix: "admin",
        actor: getAdminAuditActor(hono),
        requestContext: getAdminAuditRequestContext(hono),
      });
      return { changed: outcome.changed, result: null };
    },
  });
  const users = defineAdminApiQueryOperation({
    operationId: "admin.delegation.selectUsers",
    input: DelegationSelectorQuerySchema,

    handler: async (input) =>
      (await deps.delegationService.selectUsers(input)).map((row) => DelegationUserOptionSchema.parse(row)),
  });
  const clients = defineAdminApiQueryOperation({
    operationId: "admin.delegation.selectClients",
    input: DelegationSelectorQuerySchema,

    handler: async (input) =>
      (await deps.delegationService.selectClients(input)).map((row) => DelegationClientOptionSchema.parse(row)),
  });
  const organizations = defineAdminApiQueryOperation({
    operationId: "admin.delegation.selectOrganizations",
    input: DelegationSelectorQuerySchema,

    handler: async (input) =>
      (await deps.delegationService.selectOrganizations(input)).map((row) =>
        DelegationOrganizationOptionSchema.parse(row),
      ),
  });
  return {
    delegationAdminRouter: router({
      search: search.toTRPC(),
      create: create.toTRPC(),
      update: update.toTRPC(),
      selectUsers: users.toTRPC(),
      selectClients: clients.toTRPC(),
      selectOrganizations: organizations.toTRPC(),
    }),
  };
}
export type DelegationAdapter = ReturnType<typeof createDelegationAdapter>;
