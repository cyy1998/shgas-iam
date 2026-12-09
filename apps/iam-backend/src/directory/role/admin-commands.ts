import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import { ClientNotFoundError } from "@backend/directory/domain/client";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { RoleAssignmentTargetType, RoleKind, RoleStatus, RoleType } from "@iam/contracts-core";
import {
  InvalidRoleAssignmentScopeError,
  type RoleAssignmentCreateDto,
  RoleAssignmentTargetNotFoundError,
  type RoleAssignmentTargetSummaryDto,
  type RoleCreateDto,
  RoleHasAssignmentError,
  type RoleInclusionPatch,
  RoleNotFoundError,
  type RoleUpdateDto,
  toRoleAssignmentDto,
  toRoleDto,
} from "./admin-schema";
import { buildRoleAssignmentAudit, buildRoleAudit } from "./internal/audit";
import { createRoleRepository } from "./internal/postgres";

export interface RoleCommandDeps {
  uow: SourceUnitOfWork;
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"];
}

export function bindRoleParticipants(tx: SourceTx, source: RoleCommandDeps) {
  return {
    roleRepository: createRoleRepository(tx.db),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: readonly UserDocumentSourceChange[]) => source.recordUserDocumentChanges(tx, changes),
    },
  };
}

export function createRoleCommands(deps: RoleCommandDeps, bind = bindRoleParticipants) {
  const mutation = createAdminMutation(deps.uow);

  async function createRole(dto: RoleCreateDto, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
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
      const detail = toRoleDto({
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
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      if (inclusions !== undefined && hasInclusionChanges(inclusions)) {
        await tx.roleRepository.lockRoleInclusionGraph();
      }
      const existing = await tx.roleRepository.lockRoleRowByCode(roleCode);
      if (existing === null) throw new RoleNotFoundError();
      const statusChanged = profile.status !== undefined && profile.status !== existing.status;
      const profileChanged =
        (profile.roleName !== undefined && profile.roleName !== existing.roleName) ||
        (profile.description !== undefined && profile.description !== existing.description) ||
        statusChanged;
      const inclusionChanges =
        inclusions === undefined ? undefined : await updateInclusions(tx.roleRepository, existing, inclusions);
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
        current = updated;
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
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateRoleStatus(roleCode: string, status: RoleStatus, auditContext?: AdminAuditContext) {
    return await updateRole(roleCode, { status }, auditContext, "admin.role.status_update");
  }

  async function deleteRole(roleCode: string, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      await tx.roleRepository.lockRoleInclusionGraph();
      const existing = await tx.roleRepository.lockRoleRowByCode(roleCode);
      if (existing === null) throw new RoleNotFoundError();
      if (await tx.roleRepository.hasAssignments(existing.id)) {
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
            ...(removedInclusions.length > 0 ? { inclusions: { removedContainerRoleIds, removedMemberRoleIds } } : {}),
          },
          auditContext,
        ),
      );
      // After detaching the deleted Role, the former containers can still reach their upstream assignments.
      await tx.userDocumentInvalidation.recordChanges(
        [deleted.id, ...removedContainerRoleIds].map((roleId) => ({ kind: "role", roleId })),
      );
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function createAssignment(roleCode: string, dto: RoleAssignmentCreateDto, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      // Coordinate with Role deletion while concurrent Assignment inserts still use the unique constraint.
      const role = await tx.roleRepository.lockRoleRowByCode(roleCode, "key share");
      if (role === null) {
        throw new RoleNotFoundError();
      }
      const resolved = await resolveAssignmentTarget(dto, tx.roleRepository);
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
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const { role, assignment: existing } = await lockAssignment(tx.roleRepository, roleCode, assignmentId);
      if (existing.targetType !== RoleAssignmentTargetType.Organization) {
        throw new InvalidRoleAssignmentScopeError("仅组织角色分配允许修改作用范围");
      }
      const assignment = await tx.roleRepository.attachAssignmentTarget(existing);
      const changed = existing.includeDescendants !== includeDescendants;
      if (changed) {
        const updated = await tx.roleRepository.updateAssignmentScope(role.id, assignmentId, includeDescendants);
        if (updated === null) throw new Error("Locked Role Assignment update returned no row");
      }
      await tx.auditService.recordAuditLog(
        buildRoleAssignmentAudit(
          "admin.role.assignment.update_scope",
          role,
          { ...assignment, includeDescendants },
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
    }, adminAuditTransactionOptions(auditContext));
  }

  async function deleteAssignment(roleCode: string, assignmentId: number, auditContext?: AdminAuditContext) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const { role, assignment: existing } = await lockAssignment(tx.roleRepository, roleCode, assignmentId);
      const assignment = await tx.roleRepository.attachAssignmentTarget(existing);
      const deleted = await tx.roleRepository.deleteAssignment(role.id, assignmentId);
      if (deleted === null) throw new Error("Locked Role Assignment delete returned no row");
      await tx.auditService.recordAuditLog(
        buildRoleAssignmentAudit(
          "admin.role.assignment.delete",
          role,
          assignment,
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
    }, adminAuditTransactionOptions(auditContext));
  }

  async function lockAssignment(
    repository: ReturnType<typeof createRoleRepository>,
    roleCode: string,
    assignmentId: number,
  ) {
    const role = await repository.findRoleRowByCode(roleCode);
    if (role === null) throw new RoleNotFoundError();
    const assignment = await repository.lockAssignmentByIdForRole(role.id, assignmentId);
    if (assignment === null) throw new RoleAssignmentTargetNotFoundError("角色分配不存在");
    return { role, assignment };
  }

  return {
    createAssignment,
    createRole,
    deleteAssignment,
    deleteRole,
    updateAssignmentScope,
    updateRole,
    updateRoleStatus,
  };
}

function hasInclusionChanges(patch: RoleInclusionPatch) {
  return patch.addRoleIds.length > 0 || patch.removeRoleIds.length > 0;
}

async function updateInclusions(
  repository: ReturnType<typeof createRoleRepository>,
  container: { id: number; roleKind: RoleKind },
  patch: RoleInclusionPatch,
) {
  if (container.roleKind !== RoleKind.Composite) throw new BadRequestError("仅组合角色允许维护直接成员");
  if (!hasInclusionChanges(patch)) return patch;
  const addRoleIds = [...new Set(patch.addRoleIds)];
  const removeRoleIds = [...new Set(patch.removeRoleIds)];
  const undeleted = await repository.getUndeletedRoleIds(addRoleIds);
  if (undeleted.length !== addRoleIds.length) throw new RoleNotFoundError("成员角色不存在或已删除");
  if (await repository.wouldCreateRoleInclusionCycle(container.id, addRoleIds)) {
    throw new BadRequestError("角色包含关系不能形成循环");
  }
  return repository.applyRoleInclusionPatch(container.id, { addRoleIds, removeRoleIds });
}

interface ResolvedRoleAssignmentTarget {
  target: RoleAssignmentTargetSummaryDto;
  includeDescendants: boolean;
}

async function resolveAssignmentTarget(
  dto: RoleAssignmentCreateDto,
  repository: ReturnType<typeof createRoleRepository>,
): Promise<ResolvedRoleAssignmentTarget> {
  switch (dto.targetType) {
    case RoleAssignmentTargetType.Organization: {
      if (dto.orgCode === undefined) {
        throw new RoleAssignmentTargetNotFoundError("组织编码不能为空");
      }
      const target = await repository.getAssignableOrganizationByCode(dto.orgCode);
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
      const target = await repository.getAssignablePositionByCode(dto.posCode);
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
      const target = await repository.getAssignableEmploymentById(dto.employmentId);
      if (target === null) {
        throw new RoleAssignmentTargetNotFoundError("任职不存在或未启用");
      }
      return { target, includeDescendants: false };
    }
  }
}

export type RoleCommands = ReturnType<typeof createRoleCommands>;
