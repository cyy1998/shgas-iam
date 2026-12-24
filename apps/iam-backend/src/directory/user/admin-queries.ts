import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { selectActiveCustomAttributeValues } from "@backend/directory/domain/custom-attributes/custom-attribute.rules";
import {
  type EmploymentDetail,
  EmploymentDetailDtoSchema,
  toEmploymentDto,
} from "@backend/directory/domain/employment/schema";
import { UserDtoSchema, UserNotFoundError } from "@backend/directory/domain/user";
import { createPageResult } from "@backend/platform/runtime/pagination";
import { EmploymentStatus } from "@iam/contracts-core";
import {
  type CustomAttributeDefinition,
  CustomAttributeDefinitionSchema,
  type CustomAttributeEntityType,
} from "@iam/contracts-core/custom-attributes";
import type { UserFacts } from "./facts";
import { type UserDetailDto, type UserPaginationQueryDto, UserProfileDetailSchema } from "./internal/admin-schema";

export { UserDtoSchema } from "@backend/directory/domain/user";
export {
  type UserAdminCreateDto,
  UserAdminCreateDtoSchema,
  type UserDetailDto,
  UserDetailDtoSchema,
  type UserPaginationQueryDto,
  UserPaginationQueryDtoSchema,
  type UserUpdateDto,
  UserUpdateDtoSchema,
  type UserWecomExternalBinding,
  UserWecomExternalBindingSchema,
} from "./internal/admin-schema";

type UserRecord = NonNullable<Awaited<ReturnType<UserFacts["getUserByUsernameForAdmin"]>>>;

interface UserEmploymentQueryPort {
  getAllEmploymentsByUserIdForAdmin(
    userId: number,
    user: UserRecord,
    fullAdmin: boolean,
  ): Promise<readonly EmploymentDetail[]>;
}

export interface AdminUserQueryDeps {
  userRepository: Pick<UserFacts, "getUserByUsernameForAdmin" | "listWecomExternalBindings" | "searchUsersFuzzyPaged">;
  customAttributeDefinitions: {
    list: (entityType: CustomAttributeEntityType, enabledOnly?: boolean) => Promise<CustomAttributeDefinition[]>;
  };
  employmentRepository: UserEmploymentQueryPort;
  roleAssignmentResolver: Pick<RoleAssignmentResolver, "resolveEffectiveRoleDetails">;
}

export function createAdminUserQueries(deps: AdminUserQueryDeps) {
  async function getUserDetailByUsernameForAdmin(username: string, fullAdmin = false): Promise<UserDetailDto> {
    const user = await deps.userRepository.getUserByUsernameForAdmin(username);
    if (user === null) {
      throw new UserNotFoundError("用户不存在");
    }
    const detail = await getUserDetailForAdmin(user, fullAdmin);
    if (fullAdmin) {
      const definitions = await deps.customAttributeDefinitions.list("user", true);
      detail.customAttributeDefinitions = definitions.map((definition) =>
        CustomAttributeDefinitionSchema.parse(definition),
      );
      detail.customAttributes = selectActiveCustomAttributeValues(user.customAttributes ?? {}, definitions);
    }
    return detail;
  }

  async function getUserDetailForAdmin(user: UserRecord, fullAdmin: boolean): Promise<UserDetailDto> {
    const userDto = UserProfileDetailSchema.parse(user);
    const employments = await deps.employmentRepository.getAllEmploymentsByUserIdForAdmin(userDto.id, user, fullAdmin);
    const rolesByEmployment = await deps.roleAssignmentResolver.resolveEffectiveRoleDetails({
      employmentIds: employments.map((employment) => employment.id),
    });
    const employmentDtos = [];
    for (const employment of employments) {
      const roles = rolesByEmployment.get(employment.id) ?? [];
      const employmentDto = EmploymentDetailDtoSchema.parse(toEmploymentDto(employment));
      employmentDto.roles = roles.map((r) => r.roleCode);
      employmentDto.roleNames = Object.fromEntries(roles.map(({ roleCode, roleName }) => [roleCode, roleName]));
      employmentDtos.push(employmentDto);
    }
    userDto.employments = employmentDtos;
    const currentEmploymentDtos = employmentDtos.filter((e) => e.status === EmploymentStatus.Enable);
    userDto.roles = [...new Set(currentEmploymentDtos.flatMap((e) => e.roles))];
    userDto.roleNames = Object.fromEntries(currentEmploymentDtos.flatMap((e) => Object.entries(e.roleNames)));
    return userDto;
  }

  async function searchUsersFuzzyForAdmin(userPageQuery: UserPaginationQueryDto) {
    const { rows, total } = await deps.userRepository.searchUsersFuzzyPaged(userPageQuery);
    const result = rows.map((u) => UserDtoSchema.parse(u));
    return createPageResult({ ...userPageQuery, result, total });
  }

  return {
    getUserDetailByUsernameForAdmin,
    listWecomExternalBindings: deps.userRepository.listWecomExternalBindings,
    searchUsersFuzzyForAdmin,
  };
}

export type AdminUserQueries = ReturnType<typeof createAdminUserQueries>;
