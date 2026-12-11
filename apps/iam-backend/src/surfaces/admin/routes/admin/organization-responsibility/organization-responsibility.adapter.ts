import {
  ADMIN_ORGANIZATION_RESPONSIBILITY_LIFECYCLE_OPERATION_IDS,
  type AdminOperationId,
} from "@backend/directory/authorization/admin";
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
import {
  defineAdminApiMutationOperation,
  defineAdminApiQueryOperation,
} from "@backend/surfaces/admin/lib/admin-api-adapter";
import { router } from "@backend/surfaces/admin/lib/trpc";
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
  const listTypes = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.listTypes",
    input: z.strictObject({}),

    handler: () => deps.service.listTypes(),
  });

  const createType = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.createType",
    input: OrganizationResponsibilityTypeCreateDtoSchema,
    handler: (input, { auditContext }) => deps.typeCommands.createType(input, auditContext),
  });

  const updateType = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.updateType",
    input: OrganizationResponsibilityTypeUpdateDtoSchema,
    handler: (input, { auditContext }) => deps.typeCommands.updateType(input, auditContext),
  });

  const setTypeEnabled = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.setTypeEnabled",
    input: OrganizationResponsibilityTypeSetEnabledDtoSchema,
    handler: (input, { auditContext }) => deps.typeCommands.setTypeEnabled(input, auditContext),
  });

  const listAssignments = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.listAssignments",
    input: OrganizationResponsibilityAssignmentListQuerySchema.extend({
      orgCode: z.string(),
    }),

    handler: async (input, { authorization }) =>
      await deps.service.listAssignments(input, authorization.organizationResponsibility()),
  });

  const searchAssignments = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.searchAssignments",
    input: OrganizationResponsibilityAssignmentSearchQuerySchema,

    handler: async (input, { authorization }) =>
      await deps.service.searchAssignments(input, authorization.organizationResponsibility()),
  });

  const detailAssignment = defineAdminApiQueryOperation({
    operationId: "admin.organizationResponsibility.detailAssignment",
    input: z.strictObject({
      orgCode: z.string().optional(),
      id: z.number().int().positive(),
    }),

    handler: async (input, { authorization }) =>
      await deps.service.detailAssignment(input, authorization.organizationResponsibility()),
  });

  const createAssignment = defineAdminApiMutationOperation({
    operationId: "admin.organizationResponsibility.createAssignment",
    input: OrganizationResponsibilityAssignmentCreateDtoSchema.extend({
      orgCode: z.string(),
    }),

    handler: ({ orgCode, ...input }, { authorization, auditContext }) =>
      deps.createAssignment.execute(
        {
          ...input,
          targetOrganizationCode: orgCode,
        },
        {
          auditContext,
          authorization: authorization.organizationResponsibility(),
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

      handler: (input, { authorization, auditContext }) =>
        deps.manageAssignmentLifecycle.execute(
          { ...input, command },
          {
            auditContext,
            authorization: authorization.organizationResponsibility(),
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
