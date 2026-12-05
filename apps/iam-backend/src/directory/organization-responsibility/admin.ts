import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "./admin-commands";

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
} from "./admin-schema";

export function createOrganizationResponsibilityAdminCommands(source: AdminSourceCommandDeps) {
  return {
    createAssignment: createCreateOrganizationResponsibilityAssignmentUseCase(source),
    manageAssignmentLifecycle: createManageOrganizationResponsibilityAssignmentLifecycleUseCase(source),
  };
}
