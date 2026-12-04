import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { AdminEmploymentAuthorization } from "@backend/directory/authorization/admin";
import { EmploymentNotFoundError } from "@backend/directory/domain/employment/errors";
import { EmploymentDetailDtoSchema, toEmploymentDto } from "@backend/directory/employment/admin-schema";
import type { EmploymentRepository } from "@backend/directory/employment/internal/postgres";
import { OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import type { EmploymentAdminPaginationQueryDto } from "./admin-schema";

export interface AdminEmploymentServiceDeps {
  employmentRepository: Pick<EmploymentRepository, "getEmploymentByIdForAdmin" | "searchEmploymentsFuzzyForAdminPaged">;
  roleAssignmentResolver: Pick<RoleAssignmentResolver, "resolveEffectiveRoles">;
  roleRepository: { getRoleNamesByIds: (ids: number[]) => Promise<Array<{ roleCode: string; roleName: string }>> };
}

export function createEmploymentService(deps: AdminEmploymentServiceDeps) {
  function readScope(authorization?: AdminEmploymentAuthorization) {
    return authorization?.kind === "scoped" ? { organizationIds: authorization.organizationIds } : undefined;
  }

  async function getEmploymentDetailByIdForAdmin(id: number, authorization?: AdminEmploymentAuthorization) {
    const employment = await deps.employmentRepository.getEmploymentByIdForAdmin(id, readScope(authorization));
    if (employment === null) {
      throw new EmploymentNotFoundError();
    }
    const rolesByEmployment = await deps.roleAssignmentResolver.resolveEffectiveRoles({
      employmentIds: [employment.id],
    });
    const roles = rolesByEmployment.get(employment.id) ?? [];
    const dto = EmploymentDetailDtoSchema.parse(toEmploymentDto(employment));
    dto.roles = roles.map((r) => r.roleCode);
    dto.roleNames = Object.fromEntries(
      (await deps.roleRepository.getRoleNamesByIds(roles.map((r) => r.id))).map((role) => [
        role.roleCode,
        role.roleName,
      ]),
    );
    return { ...dto, userStatus: employment.user.status };
  }

  async function searchEmploymentsFuzzyForAdmin(
    dto: EmploymentAdminPaginationQueryDto,
    authorization?: AdminEmploymentAuthorization,
  ) {
    const scopedDto =
      authorization?.kind === "scoped" && dto.conditions.exactConditions.statuses === undefined
        ? {
            ...dto,
            conditions: {
              ...dto.conditions,
              exactConditions: {
                ...dto.conditions.exactConditions,
                statuses: [...OPEN_EMPLOYMENT_STATUSES],
              },
            },
          }
        : dto;
    const { rows, total } = await deps.employmentRepository.searchEmploymentsFuzzyForAdminPaged(
      scopedDto,
      readScope(authorization),
    );
    const result = rows.map((e) => toEmploymentDto(e));
    const pages = total === 0 ? 0 : Math.ceil(total / dto.pageSize);
    return {
      result,
      total,
      pageNum: scopedDto.pageNum,
      pageSize: scopedDto.pageSize,
      pages,
    };
  }

  return {
    getEmploymentDetailByIdForAdmin,
    searchEmploymentsFuzzyForAdmin,
  };
}

export type EmploymentService = ReturnType<typeof createEmploymentService>;

export { createEmploymentRepository, type EmploymentRepository } from "./internal/postgres";
