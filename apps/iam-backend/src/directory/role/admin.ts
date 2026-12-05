import { createRoleCommands, type RoleCommandDeps } from "./admin-commands";
import { createRoleQueries, type RoleRepository } from "./admin-queries";

export { bindRoleParticipants, createRoleCommands, type RoleCommands } from "./admin-commands";
export { createRoleQueries, createRoleRepository, type RoleQueries } from "./admin-queries";
export {
  AdminRoleDetailDtoSchema,
  RoleAssignmentCreateDtoSchema,
  RoleAssignmentDtoSchema,
  RoleAssignmentExistsError,
  RoleAssignmentPaginationQueryDtoSchema,
  RoleAssignmentScopeUpdateDtoSchema,
  RoleAssignmentTargetNotFoundError,
  RoleCodeExistsError,
  RoleCreateDtoSchema,
  RoleDtoSchema,
  RoleHasAssignmentError,
  RoleNotFoundError,
  RolePaginationQueryDtoSchema,
  RoleStatusUpdateDtoSchema,
  RoleUpdateDtoSchema,
} from "./admin-schema";

export function createRoleAdmin(source: RoleCommandDeps, repository: RoleRepository) {
  return { ...createRoleQueries(repository), ...createRoleCommands(source) };
}
