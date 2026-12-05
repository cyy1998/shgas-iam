import { OrganizationHasOpenResponsibilityAssignmentError } from "@backend/directory/domain/organization";
import { OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES } from "@backend/directory/domain/organization-responsibility";
import type { DbClient } from "@backend/platform/db";
import { organizationClosures, organizationResponsibilityAssignments } from "@backend/platform/db/schema/public";
import { and, eq, inArray } from "drizzle-orm";

export function createOrganizationResponsibilityParentLifecycleReader(db: DbClient) {
  return {
    async hasOpenAssignmentTargetingOrganizationSubtree(organizationId: number) {
      const rows = await db
        .select({ id: organizationResponsibilityAssignments.id })
        .from(organizationResponsibilityAssignments)
        .innerJoin(
          organizationClosures,
          eq(organizationResponsibilityAssignments.targetOrganizationId, organizationClosures.descendantId),
        )
        .where(
          and(
            eq(organizationClosures.ancestorId, organizationId),
            inArray(organizationResponsibilityAssignments.status, OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES),
          ),
        )
        .limit(1);
      return rows.length > 0;
    },
  };
}

export function createOrganizationResponsibilityParentLifecycleGuard(assignmentReader: {
  hasOpenAssignmentTargetingOrganizationSubtree: (organizationId: number) => Promise<boolean>;
}) {
  return {
    async assertNoOpenAssignmentsTargetingOrganizationSubtree(input: { organizationId: number }) {
      if (await assignmentReader.hasOpenAssignmentTargetingOrganizationSubtree(input.organizationId))
        throw new OrganizationHasOpenResponsibilityAssignmentError();
    },
  };
}

export type OrganizationResponsibilityParentLifecycleGuard = ReturnType<
  typeof createOrganizationResponsibilityParentLifecycleGuard
>;
