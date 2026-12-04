import { ClientNotFoundError } from "@backend/directory/domain/client";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildRoleAssignmentAudit, buildRoleAudit } from "@backend/surfaces/admin/services/audit/events/role.audit";
import type { RoleAssignmentTargetSummaryDto } from "@backend/surfaces/admin/services/role/contracts";
import {
  InvalidRoleAssignmentScopeError,
  RoleAssignmentTargetNotFoundError,
  RoleHasAssignmentError,
  RoleNotFoundError,
  toRoleAssignmentDto,
  toRoleDetailDto,
  toRoleDto,
} from "@backend/surfaces/admin/services/role/contracts";
import { RoleAssignmentTargetType, RoleKind, RoleStatus, RoleType } from "@iam/contracts-core";
import type { RoleRepository } from "./role.repository";
import type {
  RoleAssignmentCreateDto,
  RoleAssignmentPaginationQueryDto,
  RoleCreateDto,
  RoleInclusionPatch,
  RolePaginationQueryDto,
  RoleUpdateDto,
} from "./role.type";

export interface AdminRoleTransactionPorts {
  roleRepository: Pick<
    RoleRepository,
    | "countAssignmentsByRoleId"
    | "createAssignment"
    | "createRole"
    | "deleteAssignment"
    | "lockAssignmentByIdForRole"
    | "getAssignableEmploymentById"
    | "getAssignableOrganizationByCode"
    | "getAssignablePositionByCode"
    | "lockClientForRoleCreation"
    | "lockRoleByCode"
    | "getRoleByCode"
    | "lockRoleInclusionGraph"
    | "deleteRoleInclusions"
    | "getUndeletedRoleIds"
    | "wouldCreateRoleInclusionCycle"
    | "applyRoleInclusionPatch"
    | "softDeleteRoleByCode"
    | "updateAssignmentScope"
    | "updateRoleByCode"
  >;
  auditService: AuditLogWriterPort;
  userDocumentInvalidation: {
    recordChanges: (changes: readonly (AdminRoleProfileChange | AdminRoleAssignmentProfileChange)[]) => Promise<void>;
  };
}

export interface AdminRoleServiceDeps {
  roleRepository: Pick<
    RoleRepository,
    "getRoleInclusions" | "getRoleByCode" | "searchAssignmentsPaged" | "searchRolesPaged"
  >;
  uow: UnitOfWorkPort<AdminRoleTransactionPorts>;
}

export interface AdminRoleProfileChange {
  readonly kind: "role";
  readonly roleId: number;
}

export interface AdminRoleAssignmentProfileChange {
  readonly kind: "role-assignment";
  readonly targetType: RoleAssignmentTargetType;
  readonly targetId: number;
}

export function createRoleService(deps: AdminRoleServiceDeps) {
  const mutation = createAdminMutation(deps.uow);
  async function searchRolesForAdmin(input: RolePaginationQueryDto) {
    const { rows, total } = await deps.roleRepository.searchRolesPaged(input);
    return pageResult(
      rows.map((row) => toRoleDto(row)),
      total,
      input,
    );
  }

  async function getRoleDetailByCode(roleCode: string) {
    const role = await deps.roleRepository.getRoleByCode(roleCode);
    if (role === null) {
      throw new RoleNotFoundError();
    }
    return { ...toRoleDetailDto(role), ...(await deps.roleRepository.getRoleInclusions(role.id)) };
  }

  async function createRole(dto: RoleCreateDto, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (tx) => {
      const client =
        dto.roleType === RoleType.Global ? null : await tx.roleRepository.lockClientForRoleCreation(dto.clientCode);
      if (dto.roleType !== RoleType.Global && client === null) {
        throw new ClientNotFoundError("所属应用不存在");
      }

      const created = await tx.roleRepository.createRole({
        roleCode: dto.roleCode,
        roleName: dto.roleName,
        roleKind: dto.roleKind ?? RoleKind.Basic,
        roleType: dto.roleType ?? RoleType.Client,
        clientId: client?.id ?? null,
        status: dto.status ?? RoleStatus.Enable,
        description: dto.description ?? null,
      });
      if (created === null) throw new Error("Role insert returned no row");
      const detail = toRoleDetailDto({
        ...created,
        client,
        assignmentCount: 0,
      });

      await tx.auditService.recordAuditLog(
        buildRoleAudit(
          "admin.role.create",
          detail,
          {
            roleKind: detail.roleKind,
            roleType: detail.roleType,
            clientCode: client?.clientCode ?? null,
            changed: true,
          },
          auditContext,
        ),
      );
      return { changed: true, result: { ...detail, members: [], containers: [] } };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateRole(
    roleCode: string,
    data: RoleUpdateDto,
    auditContext?: AdminAuditContext,
    action = "admin.role.update",
  ) {
    const { inclusions, ...profile } = data;
    if (!Object.values(data).some((value) => value !== undefined))
      throw new BadRequestError("至少提交一个角色更新字段");
    return await mutation.locked(
      async (tx) => {
        if (inclusions !== undefined) await tx.roleRepository.lockRoleInclusionGraph();
        return tx.roleRepository.lockRoleByCode(roleCode);
      },
      () => new RoleNotFoundError(),
      async (tx, existing) => {
        const statusChanged = profile.status !== undefined && profile.status !== existing.status;
        const profileChanged =
          (profile.roleName !== undefined && profile.roleName !== existing.roleName) ||
          (profile.description !== undefined && profile.description !== existing.description) ||
          statusChanged;
        const inclusionChanges =
          inclusions === undefined ? undefined : await updateInclusions(tx, existing, inclusions);
        const inclusionsChanged =
          inclusionChanges !== undefined &&
          (inclusionChanges.addRoleIds.length > 0 || inclusionChanges.removeRoleIds.length > 0);
        const changed = profileChanged || inclusionsChanged;
        if (!changed && profile.status === undefined && inclusions === undefined) {
          return { changed: false, result: null };
        }

        let current = existing;
        if (profileChanged) {
          const updated = await tx.roleRepository.updateRoleByCode(roleCode, profile);
          if (updated === null) throw new Error("Locked Role update returned no row");
          current = { ...updated, client: existing.client, assignmentCount: existing.assignmentCount };
        }
        await tx.auditService.recordAuditLog(
          buildRoleAudit(
            action,
            current,
            {
              patch: profile,
              ...(inclusionChanges !== undefined ? { inclusionIntent: inclusions, inclusions: inclusionChanges } : {}),
              changed,
            },
            auditContext,
          ),
        );
        if (statusChanged || inclusionsChanged) {
          // The container is the stable impact anchor even after removing one of its outgoing edges.
          await tx.userDocumentInvalidation.recordChanges([{ kind: "role", roleId: existing.id }]);
        }
        return { changed, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function updateRoleStatus(roleCode: string, status: RoleStatus, auditContext?: AdminAuditContext) {
    return await updateRole(roleCode, { status }, auditContext, "admin.role.status_update");
  }

  async function deleteRole(roleCode: string, auditContext?: AdminAuditContext) {
    return await mutation.locked(
      async (tx) => {
        await tx.roleRepository.lockRoleInclusionGraph();
        return tx.roleRepository.lockRoleByCode(roleCode);
      },
      () => new RoleNotFoundError(),
      async (tx, existing) => {
        const assignmentCount = await tx.roleRepository.countAssignmentsByRoleId(existing.id);
        if (assignmentCount > 0) {
          throw new RoleHasAssignmentError();
        }
        const deleted = await tx.roleRepository.softDeleteRoleByCode(roleCode);
        if (deleted === null) throw new Error("Locked Role delete returned no row");
        const removedInclusions = await tx.roleRepository.deleteRoleInclusions(deleted.id);
        const removedContainerRoleIds = removedInclusions
          .filter(({ memberRoleId }) => memberRoleId === deleted.id)
          .map(({ containerRoleId }) => containerRoleId)
          .sort((left, right) => left - right);
        const removedMemberRoleIds = removedInclusions
          .filter(({ containerRoleId }) => containerRoleId === deleted.id)
          .map(({ memberRoleId }) => memberRoleId)
          .sort((left, right) => left - right);
        await tx.auditService.recordAuditLog(
          buildRoleAudit(
            "admin.role.delete",
            existing,
            {
              deleted: true,
              changed: true,
              ...(removedInclusions.length > 0
                ? { inclusions: { removedContainerRoleIds, removedMemberRoleIds } }
                : {}),
            },
            auditContext,
          ),
        );
        // After detaching the deleted Role, the former containers can still reach their upstream assignments.
        await tx.userDocumentInvalidation.recordChanges(
          [deleted.id, ...removedContainerRoleIds].map((roleId) => ({ kind: "role", roleId })),
        );
        return { changed: true, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function searchAssignments(roleCode: string, input: RoleAssignmentPaginationQueryDto) {
    const role = await deps.roleRepository.getRoleByCode(roleCode);
    if (role === null) {
      throw new RoleNotFoundError();
    }
    const { rows, total } = await deps.roleRepository.searchAssignmentsPaged(role.id, input);
    return pageResult(
      rows.map((row) => toRoleAssignmentDto(row)),
      total,
      input,
    );
  }

  async function createAssignment(roleCode: string, dto: RoleAssignmentCreateDto, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (tx) => {
      // Coordinate with Role deletion while concurrent Assignment inserts still use the unique constraint.
      const role = await tx.roleRepository.lockRoleByCode(roleCode, "key share");
      if (role === null) {
        throw new RoleNotFoundError();
      }
      const resolved = await resolveAssignmentTarget(dto, tx);
      const assignment = await tx.roleRepository.createAssignment({
        roleId: role.id,
        targetType: dto.targetType,
        targetId: resolved.target.id,
        includeDescendants: resolved.includeDescendants,
      });
      if (assignment === null) throw new Error("Role Assignment insert returned no row");
      const detail = toRoleAssignmentDto({
        ...assignment,
        target: resolved.target,
      });
      await tx.auditService.recordAuditLog(
        buildRoleAssignmentAudit(
          "admin.role.assignment.create",
          role,
          detail,
          { created: true, changed: true },
          auditContext,
        ),
      );
      await tx.userDocumentInvalidation.recordChanges([
        {
          kind: "role-assignment",
          targetType: assignment.targetType,
          targetId: assignment.targetId,
        },
      ]);
      return { changed: true, result: detail };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateAssignmentScope(
    roleCode: string,
    assignmentId: number,
    includeDescendants: boolean,
    auditContext?: AdminAuditContext,
  ) {
    return await mutation.locked(
      (tx) => lockAssignment(tx, roleCode, assignmentId),
      () => new RoleAssignmentTargetNotFoundError("角色分配不存在"),
      async (tx, { role, assignment: existing }) => {
        if (existing.targetType !== RoleAssignmentTargetType.Organization) {
          throw new InvalidRoleAssignmentScopeError("仅组织角色分配允许修改作用范围");
        }
        const changed = existing.includeDescendants !== includeDescendants;
        if (changed) {
          const updated = await tx.roleRepository.updateAssignmentScope(role.id, assignmentId, includeDescendants);
          if (updated === null) throw new Error("Locked Role Assignment update returned no row");
        }
        await tx.auditService.recordAuditLog(
          buildRoleAssignmentAudit(
            "admin.role.assignment.update_scope",
            role,
            { ...existing, includeDescendants },
            { previousIncludeDescendants: existing.includeDescendants, changed },
            auditContext,
          ),
        );
        if (changed) {
          await tx.userDocumentInvalidation.recordChanges([
            {
              kind: "role-assignment",
              targetType: existing.targetType,
              targetId: existing.targetId,
            },
          ]);
        }
        return { changed, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function deleteAssignment(roleCode: string, assignmentId: number, auditContext?: AdminAuditContext) {
    return await mutation.locked(
      (tx) => lockAssignment(tx, roleCode, assignmentId),
      () => new RoleAssignmentTargetNotFoundError("角色分配不存在"),
      async (tx, { role, assignment: existing }) => {
        const deleted = await tx.roleRepository.deleteAssignment(role.id, assignmentId);
        if (deleted === null) throw new Error("Locked Role Assignment delete returned no row");
        await tx.auditService.recordAuditLog(
          buildRoleAssignmentAudit(
            "admin.role.assignment.delete",
            role,
            existing,
            { deleted: true, changed: true },
            auditContext,
          ),
        );
        await tx.userDocumentInvalidation.recordChanges([
          {
            kind: "role-assignment",
            targetType: existing.targetType,
            targetId: existing.targetId,
          },
        ]);
        return { changed: true, result: null };
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  async function lockAssignment(tx: AdminRoleTransactionPorts, roleCode: string, assignmentId: number) {
    const role = await tx.roleRepository.getRoleByCode(roleCode);
    if (role === null) throw new RoleNotFoundError();
    const assignment = await tx.roleRepository.lockAssignmentByIdForRole(role.id, assignmentId);
    return assignment === null ? null : { role, assignment };
  }

  return {
    createAssignment,
    createRole,
    deleteAssignment,
    deleteRole,
    getRoleDetailByCode,
    searchAssignments,
    searchRolesForAdmin,
    updateAssignmentScope,
    updateRole,
    updateRoleStatus,
  };
}

export type RoleService = ReturnType<typeof createRoleService>;

async function updateInclusions(
  tx: AdminRoleTransactionPorts,
  container: { id: number; roleKind: RoleKind },
  patch: RoleInclusionPatch,
) {
  if (container.roleKind !== RoleKind.Composite) throw new BadRequestError("仅组合角色允许维护直接成员");
  const addRoleIds = [...new Set(patch.addRoleIds)];
  const removeRoleIds = [...new Set(patch.removeRoleIds)];
  const undeleted = await tx.roleRepository.getUndeletedRoleIds(addRoleIds);
  if (undeleted.length !== addRoleIds.length) throw new RoleNotFoundError("成员角色不存在或已删除");
  if (await tx.roleRepository.wouldCreateRoleInclusionCycle(container.id, addRoleIds)) {
    throw new BadRequestError("角色包含关系不能形成循环");
  }
  return tx.roleRepository.applyRoleInclusionPatch(container.id, { addRoleIds, removeRoleIds });
}

interface ResolvedRoleAssignmentTarget {
  target: RoleAssignmentTargetSummaryDto;
  includeDescendants: boolean;
}

async function resolveAssignmentTarget(
  dto: RoleAssignmentCreateDto,
  tx: AdminRoleTransactionPorts,
): Promise<ResolvedRoleAssignmentTarget> {
  switch (dto.targetType) {
    case RoleAssignmentTargetType.Organization: {
      if (dto.orgCode === undefined) {
        throw new RoleAssignmentTargetNotFoundError("组织编码不能为空");
      }
      const target = await tx.roleRepository.getAssignableOrganizationByCode(dto.orgCode);
      if (target === null) {
        throw new RoleAssignmentTargetNotFoundError("组织不存在或未启用");
      }
      return { target, includeDescendants: dto.includeDescendants ?? true };
    }
    case RoleAssignmentTargetType.Position: {
      if (dto.includeDescendants === true) {
        throw new InvalidRoleAssignmentScopeError("includeDescendants 仅适用于组织分配");
      }
      if (dto.posCode === undefined) {
        throw new RoleAssignmentTargetNotFoundError("岗位编码不能为空");
      }
      const target = await tx.roleRepository.getAssignablePositionByCode(dto.posCode);
      if (target === null) {
        throw new RoleAssignmentTargetNotFoundError("岗位不存在或未启用");
      }
      return { target, includeDescendants: false };
    }
    case RoleAssignmentTargetType.Employment: {
      if (dto.includeDescendants === true) {
        throw new InvalidRoleAssignmentScopeError("includeDescendants 仅适用于组织分配");
      }
      if (dto.employmentId === undefined) {
        throw new RoleAssignmentTargetNotFoundError("任职 ID 不能为空");
      }
      const target = await tx.roleRepository.getAssignableEmploymentById(dto.employmentId);
      if (target === null) {
        throw new RoleAssignmentTargetNotFoundError("任职不存在或未启用");
      }
      return { target, includeDescendants: false };
    }
  }
}

function pageResult<T>(rows: T[], total: number, input: { pageNum: number; pageSize: number }) {
  return {
    result: rows,
    total,
    pageNum: input.pageNum,
    pageSize: input.pageSize,
    pages: total === 0 ? 0 : Math.ceil(total / input.pageSize),
  };
}
