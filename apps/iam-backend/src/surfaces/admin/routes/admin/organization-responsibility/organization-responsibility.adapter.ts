import type { AdminApiOperationContext } from "@backend/surfaces/admin/lib/admin-api-adapter";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { resolveAdminOrganizationResponsibilityAuthorizationForContext } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import type { AdminOperationId } from "@backend/surfaces/admin/services/admin-authorization/admin-operation.registry";
import { ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS } from "@backend/surfaces/admin/services/admin-authorization/admin-organization-responsibility-authorization.type";
import { resolveAdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import {
  OrganizationResponsibilityAssignmentCreateDtoSchema,
  OrganizationResponsibilityAssignmentListQuerySchema,
  OrganizationResponsibilityAssignmentSearchQuerySchema,
} from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.schema";
import type { OrganizationResponsibilityService } from "@backend/surfaces/admin/services/organization-responsibility/organization-responsibility.service";
import type { CreateOrganizationResponsibilityAssignmentUseCase } from "@backend/surfaces/admin/use-cases/organization-responsibility/create-assignment/create-assignment.use-case";
import type { ManageOrganizationResponsibilityAssignmentLifecycleUseCase } from "@backend/surfaces/admin/use-cases/organization-responsibility/manage-assignment-lifecycle/manage-assignment-lifecycle.use-case";
import { ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG } from "@iam/contracts-core";
import type { OrganizationResponsibilityAssignmentLifecycleCommand as OrganizationResponsibilityAssignmentLifecycleCommandType } from "@iam/contracts-directory";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS } from "@iam/contracts-directory";
import { z } from "zod";

export interface CreateOrganizationResponsibilityAdapterDeps {
  createAssignment: CreateOrganizationResponsibilityAssignmentUseCase;
  manageAssignmentLifecycle: ManageOrganizationResponsibilityAssignmentLifecycleUseCase;
  service: OrganizationResponsibilityService;
}

export function createOrganizationResponsibilityAdapter(deps: CreateOrganizationResponsibilityAdapterDeps) {
  async function resolveAuthorization(context: AdminApiOperationContext, operationId: AdminOperationId) {
    return await resolveAdminOrganizationResponsibilityAuthorizationForContext(context.hono, operationId);
  }

  const listTypes = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.listTypes",
    input: z.strictObject({}),

    handler: async (_input, context) => {
      await resolveAuthorization(context, "admin.organizationResponsibility.listTypes");
      return ORGANIZATION_RESPONSIBILITY_TYPE_CATALOG.map((entry) => ({
        ...entry,
      }));
    },
  });

  const listAssignments = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.listAssignments",
    input: OrganizationResponsibilityAssignmentListQuerySchema.extend({
      orgCode: z.string(),
    }),

    handler: async (input, context) =>
      await deps.service.listAssignments(
        input,
        await resolveAuthorization(context, "admin.organizationResponsibility.listAssignments"),
      ),
  });

  const searchAssignments = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.searchAssignments",
    input: OrganizationResponsibilityAssignmentSearchQuerySchema,

    handler: async (input, context) =>
      await deps.service.searchAssignments(
        input,
        await resolveAuthorization(context, "admin.organizationResponsibility.searchAssignments"),
      ),
  });

  const detailAssignment = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.detailAssignment",
    input: z.strictObject({
      orgCode: z.string().optional(),
      id: z.number().int().positive(),
    }),

    handler: async (input, context) =>
      await deps.service.detailAssignment(
        input,
        await resolveAuthorization(context, "admin.organizationResponsibility.detailAssignment"),
      ),
  });

  const createAssignment = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.createAssignment",
    input: OrganizationResponsibilityAssignmentCreateDtoSchema.extend({
      orgCode: z.string(),
    }),

    handler: async ({ orgCode, ...input }, context) =>
      deps.createAssignment.execute(
        {
          ...input,
          targetOrganizationCode: orgCode,
        },
        {
          auditContext: resolveAdminAuditContext(context),
          authorization: await resolveAuthorization(context, "admin.organizationResponsibility.createAssignment"),
        },
      ),
  });

  function createLifecycleOperation(
    command: OrganizationResponsibilityAssignmentLifecycleCommandType,
    operationId: AdminOperationId,
  ) {
    return defineAdminApiMutationOperation({
      operationId,
      input: z.strictObject({ id: z.number().int().positive() }),

      handler: async (input, context) =>
        deps.manageAssignmentLifecycle.execute(
          { ...input, command },
          {
            auditContext: resolveAdminAuditContext(context),
            authorization: await resolveAuthorization(context, operationId),
          },
        ),
    });
  }

  const pauseAssignment = createLifecycleOperation(
    ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Pause,
    ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS.pause,
  );
  const resumeAssignment = createLifecycleOperation(
    ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.Resume,
    ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS.resume,
  );
  const endAssignment = createLifecycleOperation(
    ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS.End,
    ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS.end,
  );

  return {
    organizationResponsibilityAdminRouter: router({
      listTypes: listTypes.toTRPC(),
      listAssignments: listAssignments.toTRPC(),
      searchAssignments: searchAssignments.toTRPC(),
      detailAssignment: detailAssignment.toTRPC(),
      createAssignment: createAssignment.toTRPC(),
      pauseAssignment: pauseAssignment.toTRPC(),
      resumeAssignment: resumeAssignment.toTRPC(),
      endAssignment: endAssignment.toTRPC(),
    }),
  };
}

export type OrganizationResponsibilityAdapter = ReturnType<typeof createOrganizationResponsibilityAdapter>;
