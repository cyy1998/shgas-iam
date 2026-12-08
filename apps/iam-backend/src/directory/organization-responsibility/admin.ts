import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "./admin-commands";
import { createOrganizationResponsibilityTypeCommands } from "./internal/type-commands";

export {
  bindCreateOrganizationResponsibilityAssignmentParticipants,
  bindManageOrganizationResponsibilityAssignmentLifecycleParticipants,
  type CreateOrganizationResponsibilityAssignmentUseCase,
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
  type ManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "./admin-commands";
export {
  createOrganizationResponsibilityRepository,
  createOrganizationResponsibilityService,
  type OrganizationResponsibilityService,
} from "./admin-queries";
export {
  OrganizationResponsibilityAssignmentCreateDtoSchema,
  OrganizationResponsibilityAssignmentListQuerySchema,
  OrganizationResponsibilityAssignmentSearchQuerySchema,
  OrganizationResponsibilityAssignmentViewSchema,
  OrganizationResponsibilityTypeCreateDtoSchema,
  OrganizationResponsibilityTypeSetEnabledDtoSchema,
  OrganizationResponsibilityTypeUpdateDtoSchema,
} from "./admin-schema";

export function createOrganizationResponsibilityAdminCommands(source: AdminSourceCommandDeps) {
  return {
    ...createOrganizationResponsibilityTypeCommands(source),
    createAssignment: createCreateOrganizationResponsibilityAssignmentUseCase(source),
    manageAssignmentLifecycle: createManageOrganizationResponsibilityAssignmentLifecycleUseCase(source),
  };
}

export type OrganizationResponsibilityAdminCommands = ReturnType<typeof createOrganizationResponsibilityAdminCommands>;
