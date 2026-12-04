import {
  OrganizationCodeExistsError,
  OrganizationHasChildrenError,
  OrganizationHasEmploymentError,
  OrganizationHasOpenDelegationError,
  OrganizationNotFoundError,
} from "@backend/directory/domain/organization";
import { BadRequestError } from "@backend/platform/runtime/errors";
import type { UnitOfWorkPort } from "@backend/platform/unit-of-work";
import { paginate } from "@backend/surfaces/admin/lib/pagination/paginate";
import type { AdminOrganizationAuthorization } from "@backend/surfaces/admin/services/admin-authorization/admin-organization-authorization.type";
import { createAdminMutation } from "@backend/surfaces/admin/services/admin-mutation/admin-mutation";
import type { AdminAuditContext } from "@backend/surfaces/admin/services/audit/audit.context";
import { adminAuditTransactionOptions } from "@backend/surfaces/admin/services/audit/audit.context";
import type { AuditLogWriterPort } from "@backend/surfaces/admin/services/audit/audit.service";
import { buildOrganizationAudit } from "@backend/surfaces/admin/services/audit/events/organization.audit";
import type {
  CustomAttributeDefinitionReader,
  CustomAttributeValueWritePort,
} from "@backend/surfaces/admin/services/custom-attribute/custom-attribute.port";
import {
  prepareCustomAttributeWrite,
  readActiveCustomAttributes,
} from "@backend/surfaces/admin/services/custom-attribute/custom-attribute-values";
import { toOrganizationDto } from "@backend/surfaces/admin/services/organization/organization.schema";
import type {
  OrganizationCreateDto,
  OrganizationPaginationQueryDto,
  OrganizationSelectorQueryDto,
  OrganizationTreeNodeDto,
  OrganizationUpdateDto,
  OrganizationUpdateValues,
} from "@backend/surfaces/admin/services/organization/organization.type";
import { OrganizationLevel, OrganizationStatus, organizationStatusToString } from "@iam/contracts-core";
import type { OrganizationRepository } from "./organization.repository";
import type { AdminOrganizationReadScope } from "./organization.type";

type AdminOrganizationDocumentChangedField = "code" | "name" | "type" | "status" | "customAttributes";
type AdminOrganizationDocumentChange =
  | { kind: "created" | "deleted"; organizationId: number }
  | { kind: "updated"; organizationId: number; changedFields: readonly AdminOrganizationDocumentChangedField[] };

export interface AdminOrganizationTransactionPorts {
  organizationRepository: Pick<
    OrganizationRepository,
    | "lockOrganizationByCode"
    | "getAnyOrganizationByCode"
    | "getOrganizationByCode"
    | "getOrganizationByCodeForAdmin"
    | "setOrganization"
    | "updateOrganizationByCode"
    | "hasOpenDelegationsByOrganizationId"
    | "countActiveChildrenByOrgCode"
    | "countOpenEmploymentsByOrgCode"
    | "softDeleteOrganizationByCode"
  >;
  customAttributeDefinitions: CustomAttributeValueWritePort;
  auditService: AuditLogWriterPort;
  responsibilityParentLifecycle: {
    assertNoOpenAssignmentsTargetingOrganizationSubtree: (input: { organizationId: number }) => Promise<void>;
  };
  userDocumentInvalidation: {
    recordChanges: (changes: readonly AdminOrganizationProfileChange[]) => Promise<void>;
  };
  organizationDocumentInvalidation: {
    recordChanges: (changes: readonly AdminOrganizationDocumentChange[]) => Promise<void>;
  };
}

export interface AdminOrganizationServiceDeps {
  organizationRepository: Pick<
    OrganizationRepository,
    | "getAnyOrganizationByCode"
    | "listOrgChildrenByParentCode"
    | "getOrganizationByCodeForAdmin"
    | "countOpenEmploymentsByOrgCode"
    | "searchOrganizationsForAdmin"
    | "getOrganizationSelectorNodesForAdmin"
  >;
  customAttributeDefinitions: CustomAttributeDefinitionReader;
  responsibilityReader: {
    hasOpenAssignmentTargetingOrganizationSubtree: (organizationId: number) => Promise<boolean>;
    hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope: (
      organizationId: number,
      organizationIds: readonly number[],
    ) => Promise<boolean>;
  };
  uow: UnitOfWorkPort<AdminOrganizationTransactionPorts>;
}

export interface AdminOrganizationProfileChange {
  readonly kind: "organization" | "organization-custom-attributes";
  readonly organizationId: number;
}

export function createOrganizationService(deps: AdminOrganizationServiceDeps) {
  const mutation = createAdminMutation(deps.uow);
  function readScope(authorization?: AdminOrganizationAuthorization): AdminOrganizationReadScope | undefined {
    return authorization?.kind === "scoped"
      ? {
          organizationIds: authorization.organizationIds,
          rootOrganizationIds: authorization.rootOrganizationIds,
        }
      : undefined;
  }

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
      return await mutation.transaction(async (tx) => {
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

  async function getOrganizationChildrenForAdmin(
    parentOrgCode: string | null,
    pageNum: number,
    pageSize: number,
    authorization?: AdminOrganizationAuthorization,
  ) {
    const scope = readScope(authorization);
    if (
      scope &&
      parentOrgCode !== null &&
      (await deps.organizationRepository.getOrganizationByCodeForAdmin(parentOrgCode, scope)) === null
    ) {
      throw new OrganizationNotFoundError("组织不存在");
    }
    const { rows, total } = await deps.organizationRepository.listOrgChildrenByParentCode(
      parentOrgCode,
      pageNum,
      pageSize,
      scope,
    );
    const result: OrganizationTreeNodeDto[] = rows.map((r) => ({
      id: r.id,
      orgCode: r.orgCode,
      orgName: r.orgName,
      orgType: r.orgType,
      status: r.status,
      level: r.level,
      parentId: r.parentId,
      orderNum: r.orderNum,
      isLeaf: r.childCount === 0,
    }));
    const pages = total === 0 ? 0 : Math.ceil(total / pageSize);
    return { result, total, pageNum, pageSize, pages };
  }

  async function getOrganizationDetailByCodeForAdmin(orgCode: string, authorization?: AdminOrganizationAuthorization) {
    const org = await deps.organizationRepository.getOrganizationByCodeForAdmin(orgCode, readScope(authorization));
    if (org === null) {
      throw new OrganizationNotFoundError("组织不存在");
    }
    const [employmentCount, hasOpenResponsibilityAssignment, hasUnmanageableOpenResponsibilityAssignment] =
      await Promise.all([
        deps.organizationRepository.countOpenEmploymentsByOrgCode(orgCode),
        deps.responsibilityReader.hasOpenAssignmentTargetingOrganizationSubtree(org.id),
        authorization?.kind === "scoped"
          ? deps.responsibilityReader.hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope(
              org.id,
              authorization.organizationIds,
            )
          : Promise.resolve(false),
      ]);
    const dto = toOrganizationDto(org);
    const attributes =
      authorization?.kind === "full"
        ? await readActiveCustomAttributes(deps.customAttributeDefinitions, "organization", org.customAttributes ?? {})
        : undefined;
    return {
      ...dto,
      ...attributes,
      statusText: organizationStatusToString[dto.status] ?? "未知",
      childrenCount: org.children.length,
      employmentCount,
      authorizationFacts: {
        status: org.status,
        level: org.level,
        childrenCount: org.children.length,
        employmentCount,
        hasOpenResponsibilityAssignment,
        hasUnmanageableOpenResponsibilityAssignment,
      },
    };
  }

  async function searchOrganizationsForAdmin(
    query: OrganizationPaginationQueryDto,
    authorization?: AdminOrganizationAuthorization,
  ) {
    const orgs = await deps.organizationRepository.searchOrganizationsForAdmin(query, readScope(authorization));
    const vos = orgs.map((o) => {
      const dto = toOrganizationDto(o);
      return {
        ...dto,
        statusText: organizationStatusToString[dto.status] ?? "未知",
        childrenCount: o.children.length,
      };
    });
    return paginate(vos, query);
  }

  async function getOrganizationSelectorNodesForAdmin(
    query: OrganizationSelectorQueryDto,
    authorization?: AdminOrganizationAuthorization,
  ) {
    return await deps.organizationRepository.getOrganizationSelectorNodesForAdmin(query, readScope(authorization));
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
    return await mutation.locked(
      (tx) => tx.organizationRepository.lockOrganizationByCode(orgCode),
      () => new OrganizationNotFoundError(),
      async (tx, existing) => {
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
        const changedFields: AdminOrganizationDocumentChangedField[] = [];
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
      },
      adminAuditTransactionOptions(auditContext),
    );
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
    return await mutation.locked(
      (tx) => tx.organizationRepository.lockOrganizationByCode(orgCode),
      () => new OrganizationNotFoundError(),
      async (tx, existing) => {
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
      },
      adminAuditTransactionOptions(auditContext),
    );
  }

  return {
    deleteOrganization,
    getOrganizationChildrenForAdmin,
    getOrganizationDetailByCodeForAdmin,
    getOrganizationSelectorNodesForAdmin,
    searchOrganizationsForAdmin,
    setOrganization,
    updateOrganization,
    updateOrganizationStatus,
  };
}

export type OrganizationService = ReturnType<typeof createOrganizationService>;
