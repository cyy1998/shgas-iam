import type { AdminOperationId } from "@backend/directory/authorization/admin";
import { ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS } from "@backend/directory/authorization/admin";
import type {
  CreateOrganizationResponsibilityAssignmentUseCase,
  ManageOrganizationResponsibilityAssignmentLifecycleUseCase,
  OrganizationResponsibilityAdminCommands,
  OrganizationResponsibilityService,
} from "@backend/directory/organization-responsibility/admin";
import {
  OrganizationResponsibilityAssignmentCreateDtoSchema,
  OrganizationResponsibilityAssignmentListQuerySchema,
  OrganizationResponsibilityAssignmentSearchQuerySchema,
  OrganizationResponsibilityTypeCreateDtoSchema,
  OrganizationResponsibilityTypeSetEnabledDtoSchema,
  OrganizationResponsibilityTypeUpdateDtoSchema,
} from "@backend/directory/organization-responsibility/admin";
import type { AdminApiOperationContext } from "@backend/surfaces/admin/lib/admin-api-adapter";
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
import { resolveAdminOrganizationResponsibilityAuthorizationForContext } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import { resolveAdminAuditContext } from "@backend/surfaces/admin/middlewares/audit-context";
import type { OrganizationResponsibilityAssignmentLifecycleCommand as OrganizationResponsibilityAssignmentLifecycleCommandType } from "@iam/contracts-directory";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_LIFECYCLE_COMMANDS } from "@iam/contracts-directory";
import { z } from "zod";

export interface CreateOrganizationResponsibilityAdapterDeps {
  createAssignment: CreateOrganizationResponsibilityAssignmentUseCase;
  manageAssignmentLifecycle: ManageOrganizationResponsibilityAssignmentLifecycleUseCase;
  typeCommands: Pick<OrganizationResponsibilityAdminCommands, "createType" | "updateType" | "setTypeEnabled">;
  service: OrganizationResponsibilityService;
}

export function createOrganizationResponsibilityAdapter(deps: CreateOrganizationResponsibilityAdapterDeps) {
  async function resolveAuthorization(context: AdminApiOperationContext, operationId: AdminOperationId) {
    return await resolveAdminOrganizationResponsibilityAuthorizationForContext(context.hono, operationId);
  }

  const listTypes = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.listTypes",
    input: z.strictObject({}),

    handler: () => deps.service.listTypes(),
  });

  const createType = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.createType",
    input: OrganizationResponsibilityTypeCreateDtoSchema,
    handler: (input, context) => deps.typeCommands.createType(input, resolveAdminAuditContext(context)),
  });

  const updateType = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.updateType",
    input: OrganizationResponsibilityTypeUpdateDtoSchema,
    handler: (input, context) => deps.typeCommands.updateType(input, resolveAdminAuditContext(context)),
  });

  const setTypeEnabled = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.setTypeEnabled",
    input: OrganizationResponsibilityTypeSetEnabledDtoSchema,
    handler: (input, context) => deps.typeCommands.setTypeEnabled(input, resolveAdminAuditContext(context)),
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
      createType: createType.toTRPC(),
      updateType: updateType.toTRPC(),
      setTypeEnabled: setTypeEnabled.toTRPC(),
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
