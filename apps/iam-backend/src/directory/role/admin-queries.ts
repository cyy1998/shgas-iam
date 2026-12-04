import {
  type RoleAssignmentPaginationQueryDto,
  RoleNotFoundError,
  type RolePaginationQueryDto,
  toRoleAssignmentDto,
  toRoleDto,
} from "./admin-schema";
import type { RoleRepository } from "./internal/postgres";

export function createRoleQueries(roleRepository: RoleRepository) {
  async function searchRolesForAdmin(input: RolePaginationQueryDto) {
    const { rows, total } = await roleRepository.searchRolesPaged(input);
    return pageResult(
      rows.map((row) => toRoleDto(row)),
      total,
      input,
    );
  }

  async function getRoleDetailByCode(roleCode: string) {
    const role = await roleRepository.getRoleByCode(roleCode);
    if (role === null) {
      throw new RoleNotFoundError();
    }
    return { ...toRoleDto(role), ...(await roleRepository.getRoleInclusions(role.id)) };
  }

  async function searchAssignments(roleCode: string, input: RoleAssignmentPaginationQueryDto) {
    const role = await roleRepository.getRoleByCode(roleCode);
    if (role === null) {
      throw new RoleNotFoundError();
    }
    const { rows, total } = await roleRepository.searchAssignmentsPaged(role.id, input);
    return pageResult(
      rows.map((row) => toRoleAssignmentDto(row)),
      total,
      input,
    );
  }

  return { getRoleDetailByCode, searchAssignments, searchRolesForAdmin };
}

export type RoleQueries = ReturnType<typeof createRoleQueries>;

export { createRoleRepository, type RoleRepository } from "./internal/postgres";

function pageResult<T>(rows: T[], total: number, input: { pageNum: number; pageSize: number }) {
  return {
    result: rows,
    total,
    pageNum: input.pageNum,
    pageSize: input.pageSize,
    pages: total === 0 ? 0 : Math.ceil(total / input.pageSize),
  };
}
