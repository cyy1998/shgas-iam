import type { AdminOrganizationResponsibilityAuthorization } from "@backend/directory/authorization/admin";
import { OrganizationResponsibilityAssignmentNotFoundError } from "@backend/directory/domain/organization-responsibility";
import type {
  OrganizationResponsibilityAssignmentData,
  OrganizationResponsibilityAssignmentLifecycle,
  OrganizationResponsibilityAssignmentSearchPage,
  OrganizationResponsibilityAssignmentSearchQuery,
} from "@backend/directory/organization-responsibility/admin-schema";
import type { OrganizationResponsibilityRepository } from "@backend/directory/organization-responsibility/internal/postgres";
import { OrganizationResponsibilityTypeSchema } from "@iam/contracts-core";

export interface CreateOrganizationResponsibilityServiceDeps {
  repository: Pick<
    OrganizationResponsibilityRepository,
    "getAssignmentDetailForAdmin" | "listAssignmentsForAdmin" | "searchAssignmentPageForAdmin" | "listTypes"
  >;
}

type AssignmentSearchInput = Omit<OrganizationResponsibilityAssignmentSearchQuery, "lifecycle"> & {
  lifecycle?: OrganizationResponsibilityAssignmentLifecycle;
};

export function createOrganizationResponsibilityService(deps: CreateOrganizationResponsibilityServiceDeps) {
  function withAllowedActions(
    assignment: OrganizationResponsibilityAssignmentData,
    authorization: AdminOrganizationResponsibilityAuthorization,
  ) {
    return {
      ...assignment,
      allowedActions: authorization.getAllowedActions({
        status: assignment.status,
      }),
    };
  }

  async function searchAssignments(
    input: AssignmentSearchInput,
    authorization: AdminOrganizationResponsibilityAuthorization,
  ): Promise<OrganizationResponsibilityAssignmentSearchPage> {
    if (input.pageNum !== undefined || input.pageSize !== undefined) {
      const page = await deps.repository.searchAssignmentPageForAdmin(
        {
          targetOrganizationCode: input.targetOrganizationCode,
          employmentId: input.employmentId,
          userText: input.userText,
          typeCode: input.typeCode,
          lifecycle: input.lifecycle ?? "open",
          pageNum: input.pageNum ?? 1,
          pageSize: input.pageSize ?? input.limit,
        },
        authorization.readScope,
      );
      return {
        items: page.items.map((assignment) => withAllowedActions(assignment, authorization)),
        total: page.total,
        nextCursor: null,
      };
    }
    const rows = await deps.repository.listAssignmentsForAdmin(
      {
        ...input,
        lifecycle: input.lifecycle ?? "open",
        cursorId: input.cursor === undefined ? undefined : Number(input.cursor),
        limit: input.limit + 1,
      },
      authorization.readScope,
    );
    const hasNext = rows.length > input.limit;
    const items = hasNext ? rows.slice(0, input.limit) : rows;
    return {
      items: items.map((assignment) => withAllowedActions(assignment, authorization)),
      nextCursor: hasNext ? String(items.at(-1)!.id) : null,
    };
  }

  return {
    async listTypes() {
      return (await deps.repository.listTypes()).map((type) => OrganizationResponsibilityTypeSchema.parse(type));
    },
    async listAssignments(
      input: Omit<AssignmentSearchInput, "targetOrganizationCode"> & {
        orgCode: string;
      },
      authorization: AdminOrganizationResponsibilityAuthorization,
    ) {
      const { orgCode, ...filters } = input;
      return await searchAssignments(
        {
          ...filters,
          targetOrganizationCode: orgCode,
        },
        authorization,
      );
    },
    searchAssignments,
    async detailAssignment(
      input: { orgCode?: string; id: number },
      authorization: AdminOrganizationResponsibilityAuthorization,
    ) {
      const assignment = await deps.repository.getAssignmentDetailForAdmin(input, authorization.readScope);
      if (assignment === null) throw new OrganizationResponsibilityAssignmentNotFoundError();
      return withAllowedActions(assignment, authorization);
    },
  };
}

export type OrganizationResponsibilityService = ReturnType<typeof createOrganizationResponsibilityService>;

export {
  createOrganizationResponsibilityRepository,
  type OrganizationResponsibilityRepository,
} from "./internal/postgres";
