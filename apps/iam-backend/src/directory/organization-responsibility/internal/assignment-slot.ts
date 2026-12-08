import {
  assertOrganizationResponsibilityAssignmentSlotAvailable,
  OrganizationResponsibilityAssignmentUnmanageableConflictError,
} from "@backend/directory/domain/organization-responsibility";
import type { OrganizationResponsibilityRepository } from "./postgres";

export async function assertAssignmentSlotAvailable(
  store: Pick<OrganizationResponsibilityRepository, "findOpenAssignmentForSlot">,
  input: Parameters<OrganizationResponsibilityRepository["findOpenAssignmentForSlot"]>[0],
) {
  const existing = await store.findOpenAssignmentForSlot(input);
  if (existing !== null && !existing.isManageable) {
    throw new OrganizationResponsibilityAssignmentUnmanageableConflictError();
  }
  const { assignmentCardinality, employmentId } = input;
  assertOrganizationResponsibilityAssignmentSlotAvailable({ assignmentCardinality, employmentId, existing });
}
