import type { AdminOrganizationAuthorization } from "@backend/directory/authorization/admin";
import type { CustomAttributeRepository } from "@backend/directory/custom-attribute/admin-queries";
import { readActiveCustomAttributes } from "@backend/directory/custom-attribute/values";
import { OrganizationNotFoundError, toOrganizationDto } from "@backend/directory/domain/organization";
import { createPageResult } from "@backend/platform/runtime/pagination";
import { organizationStatusToString } from "@iam/contracts-core";
import type {
  AdminOrganizationReadScope,
  OrganizationPaginationQueryDto,
  OrganizationSelectorQueryDto,
  OrganizationTreeNodeDto,
} from "./admin-schema";
import type { OrganizationRepository } from "./internal/postgres";

interface OrganizationResponsibilityFactsReader {
  hasOpenAssignmentTargetingOrganizationSubtree(organizationId: number): Promise<boolean>;
  hasOpenAssignmentTargetingOrganizationSubtreeOutsideScope(
    organizationId: number,
    organizationIds: readonly number[],
  ): Promise<boolean>;
}

export function createOrganizationQueries(deps: {
  organizationRepository: OrganizationRepository;
  customAttributeDefinitions: CustomAttributeRepository;
  responsibilityReader: OrganizationResponsibilityFactsReader;
}) {
  function readScope(authorization?: AdminOrganizationAuthorization): AdminOrganizationReadScope | undefined {
    return authorization?.kind === "scoped"
      ? {
          organizationIds: authorization.organizationIds,
          rootOrganizationIds: authorization.rootOrganizationIds,
        }
      : undefined;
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
    return createPageResult({ result, total, pageNum, pageSize });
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
    const pageSize = Math.max(1, Math.min(query.pageSize || 10, 100));
    const total = vos.length;
    const pages = Math.max(1, Math.ceil(total / pageSize));
    const pageNum = Math.min(Math.max(1, query.pageNum || 1), pages);
    const start = (pageNum - 1) * pageSize;
    return { result: vos.slice(start, start + pageSize), total, pageNum, pageSize, pages };
  }

  async function getOrganizationSelectorNodesForAdmin(
    query: OrganizationSelectorQueryDto,
    authorization?: AdminOrganizationAuthorization,
  ) {
    return await deps.organizationRepository.getOrganizationSelectorNodesForAdmin(query, readScope(authorization));
  }

  return {
    getOrganizationChildrenForAdmin,
    getOrganizationDetailByCodeForAdmin,
    getOrganizationSelectorNodesForAdmin,
    searchOrganizationsForAdmin,
  };
}

export type OrganizationQueries = ReturnType<typeof createOrganizationQueries>;

export { createOrganizationRepository, type OrganizationRepository } from "./internal/postgres";
