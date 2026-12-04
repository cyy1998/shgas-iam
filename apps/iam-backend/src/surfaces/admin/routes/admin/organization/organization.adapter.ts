import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { getAdminAuthorizationContext } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import { resolveAdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import {
  OrganizationChildrenQueryDtoSchema,
  OrganizationCreateDtoSchema,
  OrganizationPaginationQueryDtoSchema,
  OrganizationSelectorQueryDtoSchema,
  OrganizationUpdateDtoSchema,
} from "@backend/surfaces/admin/services/organization/organization.schema";
import type { OrganizationService } from "@backend/surfaces/admin/services/organization/organization.service";
import { OrganizationStatus } from "@iam/contracts-core";
import { z } from "zod";

export interface CreateOrganizationAdapterDeps {
  organizationService: Pick<
    OrganizationService,
    | "deleteOrganization"
    | "getOrganizationChildrenForAdmin"
    | "getOrganizationDetailByCodeForAdmin"
    | "getOrganizationSelectorNodesForAdmin"
    | "searchOrganizationsForAdmin"
    | "setOrganization"
    | "updateOrganization"
    | "updateOrganizationStatus"
  >;
}

export function createOrganizationAdapter(deps: CreateOrganizationAdapterDeps) {
  async function resolveOrganizationAuthorization(hono: Parameters<typeof getAdminAuthorizationContext>[0]) {
    const { actor, policy } = getAdminAuthorizationContext(hono);
    return await policy.getOrganizationAuthorization(actor);
  }

  const searchOrganization = defineAdminApiQueryOperation({
    operationId: "admin.organization.search",
    input: OrganizationPaginationQueryDtoSchema,

    handler: async (input, context) => {
      return await deps.organizationService.searchOrganizationsForAdmin(
        input,
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const getOrganizationChildren = defineAdminApiQueryOperation({
    operationId: "admin.organization.children",
    input: OrganizationChildrenQueryDtoSchema,

    handler: async ({ parentOrgCode, pageNum, pageSize }, context) => {
      return await deps.organizationService.getOrganizationChildrenForAdmin(
        parentOrgCode ?? null,
        pageNum,
        pageSize,
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const getOrganizationSelector = defineAdminApiQueryOperation({
    operationId: "admin.organization.selector",
    input: OrganizationSelectorQueryDtoSchema,

    handler: async (input, context) => {
      return await deps.organizationService.getOrganizationSelectorNodesForAdmin(
        input,
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const getOrganization = defineAdminApiQueryOperation({
    operationId: "admin.organization.detail",
    input: z.object({ orgCode: z.string() }),

    handler: async ({ orgCode }, context) => {
      const authorization = await resolveOrganizationAuthorization(context.hono);
      const { authorizationFacts, ...detail } = await deps.organizationService.getOrganizationDetailByCodeForAdmin(
        orgCode,
        authorization,
      );
      return {
        ...detail,
        allowedActions: authorization.getAllowedActions(authorizationFacts),
      };
    },
  });

  const createOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.create",
    input: OrganizationCreateDtoSchema,

    handler: async (input, context) => {
      return await deps.organizationService.setOrganization(
        input,
        resolveAdminAuditContext(context),
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const updateOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.update",
    input: z.object({
      orgCode: z.string(),
      data: OrganizationUpdateDtoSchema,
    }),

    handler: async ({ orgCode, data }, context) => {
      return await deps.organizationService.updateOrganization(
        orgCode,
        data,
        resolveAdminAuditContext(context),
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const updateOrganizationStatus = defineAdminApiMutationOperation({
    operationId: "admin.organization.updateStatus",
    input: z.object({
      orgCode: z.string(),
      status: z.enum(OrganizationStatus),
    }),

    handler: async ({ orgCode, status }, context) => {
      return await deps.organizationService.updateOrganizationStatus(
        orgCode,
        status,
        resolveAdminAuditContext(context),
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const deleteOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.delete",
    input: z.object({ orgCode: z.string() }),

    handler: async ({ orgCode }, context) => {
      return await deps.organizationService.deleteOrganization(
        orgCode,
        resolveAdminAuditContext(context),
        await resolveOrganizationAuthorization(context.hono),
      );
    },
  });

  const organizationAdminRouter = router({
    search: searchOrganization.toTRPC(),
    children: getOrganizationChildren.toTRPC(),
    selector: getOrganizationSelector.toTRPC(),
    detail: getOrganization.toTRPC(),
    create: createOrganization.toTRPC(),
    update: updateOrganization.toTRPC(),
    updateStatus: updateOrganizationStatus.toTRPC(),
    delete: deleteOrganization.toTRPC(),
  });

  return {
    organizationAdminRouter,
  };
}

export type OrganizationAdapter = ReturnType<typeof createOrganizationAdapter>;
