import {
  type AdminAuditContext,
  adminAuditTransactionOptions,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import { createAdminMutation } from "@backend/directory/admin/mutation";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createOrganizationResponsibilityParentLifecycleGuard,
  createOrganizationResponsibilityParentLifecycleReader,
} from "@backend/directory/assignment-resolution/organization-responsibility/parent-lifecycle";
import type { AdminOrganizationAuthorization } from "@backend/directory/authorization/admin";
import { createCustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { prepareCustomAttributeWrite } from "@backend/directory/custom-attribute/values";
import {
  OrganizationCodeExistsError,
  OrganizationHasChildrenError,
  OrganizationHasEmploymentError,
  OrganizationHasOpenDelegationError,
  OrganizationNotFoundError,
  toOrganizationDto,
} from "@backend/directory/domain/organization";
import type {
  OrganizationDocumentChangedField,
  OrganizationDocumentSourceChange,
  UserDocumentSourceChange,
} from "@backend/directory/source-changes";
import type { DbTransaction } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { SourceTx, SourceUnitOfWork } from "@backend/platform/unit-of-work";
import { OrganizationLevel, OrganizationStatus } from "@iam/contracts-core";
import type { OrganizationCreateDto, OrganizationUpdateDto, OrganizationUpdateValues } from "./admin-schema";
import { buildOrganizationAudit } from "./internal/audit";
import { createOrganizationRepository, type OrganizationRepository } from "./internal/postgres";

export interface OrganizationCommandDeps {
  organizationRepository: OrganizationRepository;
  uow: SourceUnitOfWork;
  recordUserDocumentChanges: AdminSourceCommandDeps["recordUserDocumentChanges"];
  recordOrganizationDocumentChanges: (
    tx: SourceTx,
    changes: readonly OrganizationDocumentSourceChange[],
  ) => Promise<void>;
}

export function bindOrganizationParticipants(tx: SourceTx, source: OrganizationCommandDeps) {
  return {
    organizationRepository: createOrganizationRepository(tx.db as DbTransaction),
    customAttributeDefinitions: createCustomAttributeRepository(tx.db),
    responsibilityParentLifecycle: createOrganizationResponsibilityParentLifecycleGuard(
      createOrganizationResponsibilityParentLifecycleReader(tx.db as DbTransaction),
    ),
    auditService: createAdminAuditWriter(createAuditRepository(tx.db)),
    userDocumentInvalidation: {
      recordChanges: (changes: readonly UserDocumentSourceChange[]) => source.recordUserDocumentChanges(tx, changes),
    },
    organizationDocumentInvalidation: {
      recordChanges: (changes: readonly OrganizationDocumentSourceChange[]) =>
        source.recordOrganizationDocumentChanges(tx, changes),
    },
  };
}

export function createOrganizationCommands(deps: OrganizationCommandDeps, bind = bindOrganizationParticipants) {
  const mutation = createAdminMutation(deps.uow);

  async function setOrganization(
    organizationCreateDto: OrganizationCreateDto,
    auditContext?: AdminAuditContext,
    authorization?: AdminOrganizationAuthorization,
  ) {
    const { customAttributes, ...profile } = organizationCreateDto;
    if (authorization?.kind === "scoped" && customAttributes !== undefined) {
      authorization.denyMutation({
        operationId: "admin.organization.create",
        resourceIdentifier: profile.orgCode,
        reason: "ACTION_NOT_GRANTED",
      });
    }
    if (profile.status !== undefined && profile.status !== OrganizationStatus.Enable)
      throw new BadRequestError("组织只允许以 Enable 创建");
    try {
      return await mutation.transaction(async (sourceTx) => {
        const tx = bind(sourceTx, deps);
        const newOrg = await tx.organizationRepository.getAnyOrganizationByCode(organizationCreateDto.orgCode);
        let parentOrg = organizationCreateDto.parentCode
          ? await tx.organizationRepository.getOrganizationByCode(organizationCreateDto.parentCode)
          : null;
        if (authorization?.kind === "scoped") {
          const parentCode = organizationCreateDto.parentCode;
          if (typeof parentCode !== "string" || parentCode.length === 0) {
            return authorization.denyMutation({
              operationId: "admin.organization.create",
              resourceIdentifier: organizationCreateDto.orgCode,
              reason: "ACTION_NOT_GRANTED",
            });
          }
          const candidateParent = await tx.organizationRepository.getOrganizationByCodeForAdmin(parentCode);
          if (candidateParent === null || !authorization.organizationIds.includes(candidateParent.id)) {
            authorization.denyMutation({
              operationId: "admin.organization.create",
              resourceIdentifier: parentCode,
              reason: "RESOURCE_OUT_OF_SCOPE",
              concealExistence: true,
            });
          }
          if (candidateParent === null) throw new OrganizationNotFoundError();
          if (
            candidateParent.status !== OrganizationStatus.Enable ||
            candidateParent.level === OrganizationLevel.Five
          ) {
            authorization.denyMutation({
              operationId: "admin.organization.create",
              resourceIdentifier: parentCode,
              reason: "RESOURCE_STATE_NOT_ACTIONABLE",
            });
          }
          parentOrg = candidateParent;
        }
        if (authorization?.kind === "scoped" && newOrg !== null && !authorization.organizationIds.includes(newOrg.id)) {
          authorization.denyMutation({
            operationId: "admin.organization.create",
            resourceIdentifier: organizationCreateDto.orgCode,
            reason: "RESOURCE_OUT_OF_SCOPE",
            concealExistence: true,
          });
        }
        if (newOrg !== null) {
          throw new OrganizationCodeExistsError("待创建组织编码已存在");
        }
        if (organizationCreateDto.parentCode && parentOrg === null)
          throw new OrganizationNotFoundError("父组织不存在或未启用");
        const attributes = await prepareCustomAttributeWrite(
          tx.customAttributeDefinitions,
          "organization",
          {},
          customAttributes,
        );
        const created = await tx.organizationRepository.setOrganization(
          {
            ...profile,
            status: OrganizationStatus.Enable,
            ...(attributes.changes.length > 0 ? { customAttributes: attributes.values } : {}),
          },
          parentOrg,
        );
        if (created === null) throw new Error("Organization insert returned no row");
        await tx.organizationDocumentInvalidation.recordChanges([{ kind: "created", organizationId: created.id }]);
        await tx.auditService.recordAuditLog(
          buildOrganizationAudit(
            "admin.organization.create",
            created,
            {
              changed: true,
              parentCode: organizationCreateDto.parentCode ?? null,
              orgType: profile.orgType,
              ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
            },
            auditContext,
          ),
        );
        return {
          changed: true,
          result: {
            ...toOrganizationDto(created),
            ...(attributes.changes.length > 0 ? { customAttributes: attributes.values } : {}),
          },
        };
      }, adminAuditTransactionOptions(auditContext));
    } catch (error) {
      if (authorization?.kind === "scoped" && error instanceof OrganizationCodeExistsError) {
        // The failed transaction has rolled back; use the root reader for visibility.
        const occupied = await deps.organizationRepository.getAnyOrganizationByCode(organizationCreateDto.orgCode);
        if (occupied === null || !authorization.organizationIds.includes(occupied.id)) {
          authorization.denyMutation({
            operationId: "admin.organization.create",
            resourceIdentifier: organizationCreateDto.orgCode,
            reason: "RESOURCE_OUT_OF_SCOPE",
            concealExistence: true,
          });
        }
      }
      throw error;
    }
  }

  async function updateOrganization(
    orgCode: string,
    input: OrganizationUpdateDto,
    auditContext?: AdminAuditContext,
    authorization?: AdminOrganizationAuthorization,
    action = "admin.organization.update",
  ) {
    const { customAttributes, ...data } = input;
    if (authorization?.kind === "scoped" && customAttributes !== undefined) {
      authorization.denyMutation({
        operationId: "admin.organization.update",
        resourceIdentifier: orgCode,
        reason: "ACTION_NOT_GRANTED",
      });
    }
    if (Object.keys(customAttributes ?? {}).length === 0 && !Object.values(data).some((value) => value !== undefined))
      throw new BadRequestError("至少提交一个组织更新字段");
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const existing = await tx.organizationRepository.lockOrganizationByCode(orgCode);
      if (existing === null) throw new OrganizationNotFoundError();
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(existing.id)) {
        authorization.denyMutation({
          operationId:
            action === "admin.organization.status_update"
              ? "admin.organization.updateStatus"
              : "admin.organization.update",
          resourceIdentifier: orgCode,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      if (authorization?.kind === "scoped" && data.orgCode !== undefined && data.orgCode !== orgCode) {
        authorization.denyMutation({
          operationId: "admin.organization.update",
          resourceIdentifier: orgCode,
          reason: "ACTION_NOT_GRANTED",
        });
      }
      const updates: OrganizationUpdateValues = {};
      const changedFields: OrganizationDocumentChangedField[] = [];
      if (data.orgCode !== undefined && data.orgCode !== existing.orgCode) {
        updates.orgCode = data.orgCode;
        changedFields.push("code");
      }
      if (data.orgName !== undefined && data.orgName !== existing.orgName) {
        updates.orgName = data.orgName;
        changedFields.push("name");
      }
      if (data.orgType !== undefined && data.orgType !== existing.orgType) {
        updates.orgType = data.orgType;
        changedFields.push("type");
      }
      if (data.status !== undefined && data.status !== existing.status) {
        updates.status = data.status;
        changedFields.push("status");
      }
      const attributes = await prepareCustomAttributeWrite(
        tx.customAttributeDefinitions,
        "organization",
        existing.customAttributes ?? {},
        customAttributes,
      );
      if (attributes.changes.length > 0) {
        updates.customAttributes = attributes.values;
        changedFields.push("customAttributes");
      }
      const changed = changedFields.length > 0;
      if (!changed && data.status === undefined) return { changed: false, result: null };
      if (updates.orgCode !== undefined) {
        const conflict = await tx.organizationRepository.getAnyOrganizationByCode(updates.orgCode);
        if (conflict !== null) {
          throw new OrganizationCodeExistsError(`组织编码已存在: ${updates.orgCode}`);
        }
      }
      const becomesInactive = updates.status !== undefined && updates.status !== OrganizationStatus.Enable;
      if (becomesInactive) {
        await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree({
          organizationId: existing.id,
        });
        const employmentCount = await tx.organizationRepository.countOpenEmploymentsByOrgCode(orgCode);
        if (employmentCount > 0) {
          throw new OrganizationHasEmploymentError();
        }
      }
      if (changed) {
        const updated = await tx.organizationRepository.updateOrganizationByCode(orgCode, updates);
        if (updated === null) throw new Error("Locked Organization update returned no row");
      }
      await tx.auditService.recordAuditLog(
        buildOrganizationAudit(
          action,
          {
            ...existing,
            orgCode: data.orgCode ?? existing.orgCode,
            orgName: data.orgName ?? existing.orgName,
            status: data.status ?? existing.status,
          },
          {
            patch: data,
            ...(attributes.changes.length > 0 ? { customAttributeChanges: attributes.changes } : {}),
            previousOrgCode: orgCode,
            changed,
          },
          auditContext,
        ),
      );
      if (changed) {
        await tx.organizationDocumentInvalidation.recordChanges([
          { kind: "updated", organizationId: existing.id, changedFields },
        ]);
        const kind = changedFields.some((field) => field !== "customAttributes")
          ? "organization"
          : "organization-custom-attributes";
        await tx.userDocumentInvalidation.recordChanges([{ kind, organizationId: existing.id }]);
        if (becomesInactive) {
          await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree({
            organizationId: existing.id,
          });
        }
      }
      return { changed, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  async function updateOrganizationStatus(
    orgCode: string,
    status: OrganizationStatus,
    auditContext?: AdminAuditContext,
    authorization?: AdminOrganizationAuthorization,
  ) {
    return await updateOrganization(
      orgCode,
      { status },
      auditContext,
      authorization,
      "admin.organization.status_update",
    );
  }

  async function deleteOrganization(
    orgCode: string,
    auditContext?: AdminAuditContext,
    authorization?: AdminOrganizationAuthorization,
  ) {
    return await mutation.transaction(async (sourceTx) => {
      const tx = bind(sourceTx, deps);
      const existing = await tx.organizationRepository.lockOrganizationByCode(orgCode);
      if (existing === null) throw new OrganizationNotFoundError();
      if (authorization?.kind === "scoped" && !authorization.organizationIds.includes(existing.id)) {
        authorization.denyMutation({
          operationId: "admin.organization.delete",
          resourceIdentifier: orgCode,
          reason: "RESOURCE_OUT_OF_SCOPE",
          concealExistence: true,
        });
      }
      if (await tx.organizationRepository.hasOpenDelegationsByOrganizationId(existing.id))
        throw new OrganizationHasOpenDelegationError();
      await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree({
        organizationId: existing.id,
      });
      const childrenCount = await tx.organizationRepository.countActiveChildrenByOrgCode(orgCode);
      if (childrenCount > 0) {
        throw new OrganizationHasChildrenError();
      }
      const employmentCount = await tx.organizationRepository.countOpenEmploymentsByOrgCode(orgCode);
      if (employmentCount > 0) {
        throw new OrganizationHasEmploymentError();
      }
      const deleted = await tx.organizationRepository.softDeleteOrganizationByCode(orgCode);
      if (deleted === null) throw new Error("Locked Organization delete returned no row");
      await tx.organizationDocumentInvalidation.recordChanges([{ kind: "deleted", organizationId: existing.id }]);
      await tx.auditService.recordAuditLog(
        buildOrganizationAudit(
          "admin.organization.delete",
          existing,
          {
            deleted: true,
            changed: true,
          },
          auditContext,
        ),
      );
      await tx.userDocumentInvalidation.recordChanges([{ kind: "organization", organizationId: existing.id }]);
      await tx.responsibilityParentLifecycle.assertNoOpenAssignmentsTargetingOrganizationSubtree({
        organizationId: deleted.id,
      });
      return { changed: true, result: null };
    }, adminAuditTransactionOptions(auditContext));
  }

  return {
    deleteOrganization,
    setOrganization,
    updateOrganization,
    updateOrganizationStatus,
  };
}

export type OrganizationCommands = ReturnType<typeof createOrganizationCommands>;
