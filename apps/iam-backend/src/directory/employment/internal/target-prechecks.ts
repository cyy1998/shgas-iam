import { EmploymentAlreadyExistsError, PositionNotFoundError } from "@backend/directory/domain/employment/errors";
import { OrganizationNotFoundError } from "@backend/directory/domain/organization";
import { OrganizationStatus, PositionStatus } from "@iam/contracts-core";
import type { EmploymentRepository } from "./postgres";

export function assertEnabledEmploymentOrganization<T extends { status: OrganizationStatus; isDelete: boolean }>(
  organization: T | null,
  message = "组织未启用或不存在",
): asserts organization is T {
  if (organization === null || organization.isDelete || organization.status !== OrganizationStatus.Enable) {
    throw new OrganizationNotFoundError(message);
  }
}

export function assertEnabledEmploymentPosition<T extends { status: PositionStatus; isDelete: boolean }>(
  position: T | null,
  message = "岗位未启用或不存在",
): asserts position is T {
  if (position === null || position.isDelete || position.status !== PositionStatus.Enable) {
    throw new PositionNotFoundError(message);
  }
}

export async function assertOpenEmploymentRelationshipAvailable(
  store: Pick<EmploymentRepository, "getOpenEmploymentByUserOrgPosId">,
  relationship: { userId: number; orgId: number; posId: number },
  excludeEmploymentId?: number,
) {
  const { userId, orgId, posId } = relationship;
  const conflict = await store.getOpenEmploymentByUserOrgPosId(userId, orgId, posId, excludeEmploymentId);
  if (conflict !== null) throw new EmploymentAlreadyExistsError();
}
