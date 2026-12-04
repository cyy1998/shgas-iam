import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { selectActiveCustomAttributeValues } from "@backend/directory/domain/custom-attributes/custom-attribute.rules";
import { UserDtoSchema, UserNotFoundError } from "@backend/directory/domain/user";
import type { EmploymentRepository } from "@backend/directory/employment/admin-queries";
import { EmploymentDetailDtoSchema, toEmploymentDto } from "@backend/directory/employment/admin-schema";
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

export interface AdminUserQueryDeps {
  userRepository: Pick<UserFacts, "getUserByUsernameForAdmin" | "listWecomExternalBindings" | "searchUsersFuzzyPaged">;
  customAttributeDefinitions: {
    list: (entityType: CustomAttributeEntityType, enabledOnly?: boolean) => Promise<CustomAttributeDefinition[]>;
  };
  employmentRepository: Pick<EmploymentRepository, "getAllEmploymentsByUserIdForAdmin">;
  roleAssignmentResolver: Pick<RoleAssignmentResolver, "resolveEffectiveRoles">;
  roleRepository: { getRoleNamesByIds: (ids: number[]) => Promise<Array<{ roleCode: string; roleName: string }>> };
}

export function createAdminUserQueries(deps: AdminUserQueryDeps) {
  async function getUserDetailByUsernameForAdmin(
    username: string,
    includeCustomAttributes = false,
  ): Promise<UserDetailDto> {
    const user = await deps.userRepository.getUserByUsernameForAdmin(username);
    if (user === null) {
      throw new UserNotFoundError("用户不存在");
    }
    const detail = await getUserDetailForAdmin(user);
    if (includeCustomAttributes) {
      const definitions = await deps.customAttributeDefinitions.list("user", true);
      detail.customAttributeDefinitions = definitions.map((definition) =>
        CustomAttributeDefinitionSchema.parse(definition),
      );
      detail.customAttributes = selectActiveCustomAttributeValues(user.customAttributes ?? {}, definitions);
    }
    return detail;
  }

  async function getUserDetailForAdmin(user: UserRecord): Promise<UserDetailDto> {
    const userDto = UserProfileDetailSchema.parse(user);
    const employments = await deps.employmentRepository.getAllEmploymentsByUserIdForAdmin(userDto.id);
    const rolesByEmployment = await deps.roleAssignmentResolver.resolveEffectiveRoles({
      employmentIds: employments.map((employment) => employment.id),
    });
    const employmentDtos = [];
    const roleIds = [...new Set([...rolesByEmployment.values()].flatMap((roles) => roles.map((role) => role.id)))];
    const roleNames = new Map(
      (await deps.roleRepository.getRoleNamesByIds(roleIds)).map((role) => [role.roleCode, role.roleName]),
    );
    for (const employment of employments) {
      const roles = rolesByEmployment.get(employment.id) ?? [];
      const employmentDto = EmploymentDetailDtoSchema.parse(toEmploymentDto(employment));
      employmentDto.roles = roles.map((r) => r.roleCode);
      employmentDto.roleNames = Object.fromEntries(
        roles.flatMap((role) => {
          const name = roleNames.get(role.roleCode);
          return name === undefined ? [] : [[role.roleCode, name]];
        }),
      );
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
    const pages = total === 0 ? 0 : Math.ceil(total / userPageQuery.pageSize);
    return {
      result,
      total,
      pageNum: userPageQuery.pageNum,
      pageSize: userPageQuery.pageSize,
      pages,
    };
  }

  return {
    getUserDetailForAdmin,
    getUserDetailByUsernameForAdmin,
    listWecomExternalBindings: deps.userRepository.listWecomExternalBindings,
    searchUsersFuzzyForAdmin,
  };
}

export type AdminUserQueries = ReturnType<typeof createAdminUserQueries>;
