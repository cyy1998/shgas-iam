import type { OrganizationCommands, OrganizationQueries } from "@backend/directory/organization/admin";
import {
  OrganizationChildrenQueryDtoSchema,
  OrganizationCreateDtoSchema,
  OrganizationPaginationQueryDtoSchema,
  OrganizationSelectorQueryDtoSchema,
  OrganizationUpdateDtoSchema,
} from "@backend/directory/organization/admin";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { OrganizationStatus } from "@iam/contracts-core";
import { z } from "zod";

export interface CreateOrganizationAdapterDeps {
  organizationService: OrganizationCommands & OrganizationQueries;
}

export function createOrganizationAdapter(deps: CreateOrganizationAdapterDeps) {
  const searchOrganization = defineAdminApiQueryOperation({
    operationId: "admin.organization.search",
    input: OrganizationPaginationQueryDtoSchema,

    handler: async (input, { authorization }) => {
      return await deps.organizationService.searchOrganizationsForAdmin(input, authorization.organization());
    },
  });

  const getOrganizationChildren = defineAdminApiQueryOperation({
    operationId: "admin.organization.children",
    input: OrganizationChildrenQueryDtoSchema,

    handler: async ({ parentOrgCode, pageNum, pageSize }, { authorization }) => {
      return await deps.organizationService.getOrganizationChildrenForAdmin(
        parentOrgCode ?? null,
        pageNum,
        pageSize,
        authorization.organization(),
      );
    },
  });

  const getOrganizationSelector = defineAdminApiQueryOperation({
    operationId: "admin.organization.selector",
    input: OrganizationSelectorQueryDtoSchema,

    handler: async (input, { authorization }) => {
      return await deps.organizationService.getOrganizationSelectorNodesForAdmin(input, authorization.organization());
    },
  });

  const getOrganization = defineAdminApiQueryOperation({
    operationId: "admin.organization.detail",
    input: z.object({ orgCode: z.string() }),

    handler: async ({ orgCode }, { authorization }) => {
      const organizationAuthorization = authorization.organization();
      const { authorizationFacts, ...detail } = await deps.organizationService.getOrganizationDetailByCodeForAdmin(
        orgCode,
        organizationAuthorization,
      );
      return {
        ...detail,
        allowedActions: organizationAuthorization.getAllowedActions(authorizationFacts),
      };
    },
  });

  const createOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.create",
    input: OrganizationCreateDtoSchema,

    handler: async (input, { authorization, auditContext }) => {
      return await deps.organizationService.setOrganization(input, auditContext, authorization.organization());
    },
  });

  const updateOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.update",
    input: z.object({
      orgCode: z.string(),
      data: OrganizationUpdateDtoSchema,
    }),

    handler: async ({ orgCode, data }, { authorization, auditContext }) => {
      return await deps.organizationService.updateOrganization(
        orgCode,
        data,
        auditContext,
        authorization.organization(),
      );
    },
  });

  const updateOrganizationStatus = defineAdminApiMutationOperation({
    operationId: "admin.organization.updateStatus",
    input: z.object({
      orgCode: z.string(),
      status: z.enum(OrganizationStatus),
    }),

    handler: async ({ orgCode, status }, { authorization, auditContext }) => {
      return await deps.organizationService.updateOrganizationStatus(
        orgCode,
        status,
        auditContext,
        authorization.organization(),
      );
    },
  });

  const deletionTarget = z.strictObject({ orgCode: z.string().min(1), targetId: z.int().positive() });
  const previewDelete = defineAdminApiQueryOperation({
    operationId: "admin.organization.previewDelete",
    input: deletionTarget,
    noStore: true,
    handler: (input, { authorization }) => deps.organizationService.previewDelete(input, authorization),
  });
  const confirmDelete = defineAdminApiMutationOperation({
    operationId: "admin.organization.confirmDelete",
    input: deletionTarget.extend({ version: z.string().regex(/^[a-f0-9]{64}$/) }),
    handler: (input, { authorization, auditContext }) =>
      deps.organizationService.confirmDelete(input, auditContext, authorization),
  });

  const deleteOrganization = defineAdminApiMutationOperation({
    operationId: "admin.organization.delete",
    input: z.object({ orgCode: z.string() }),

    handler: async ({ orgCode }, { authorization, auditContext }) => {
      return await deps.organizationService.deleteOrganization(orgCode, auditContext, authorization.organization());
    },
  });

  const organizationAdminRouter = router({
    search: searchOrganization,
    children: getOrganizationChildren,
    selector: getOrganizationSelector,
    detail: getOrganization,
    create: createOrganization,
    update: updateOrganization,
    updateStatus: updateOrganizationStatus,
    previewDelete,
    confirmDelete,
    delete: deleteOrganization,
  });

  return {
    organizationAdminRouter,
  };
}

export type OrganizationAdapter = ReturnType<typeof createOrganizationAdapter>;
