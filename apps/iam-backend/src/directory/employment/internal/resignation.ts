import {
  createEmploymentLifecycle,
  type EndedEmployment,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { AdminUserAuthorization } from "@backend/directory/authorization/admin";
import type { UserFacts } from "@backend/directory/user/facts";
import { type AdminAuditContext, buildAdminResourceAudit } from "@backend/platform/runtime/audit";
import { EmploymentStatus, isOpenEmploymentStatus, type UserStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import type { EmploymentParticipants } from "./participants";

type ResignationTarget = { id: number; username: string; status: UserStatus; isDelete: boolean };

type ResignationOrganization = { organizationId: number; isEnded: boolean };

export async function assertResignationAllowed(
  reader: Pick<UserFacts, "getResignationEmploymentOrganizations">,
  user: ResignationTarget,
  authorization?: AdminUserAuthorization,
) {
  if (authorization?.kind !== "scoped") return;
  assertResignationScope(user, authorization, await reader.getResignationEmploymentOrganizations(user.id));
}

function assertResignationScope(
  user: ResignationTarget,
  authorization: Extract<AdminUserAuthorization, { kind: "scoped" }>,
  organizations: readonly ResignationOrganization[],
) {
  const open = new Set<number>();
  const ended = new Set<number>();
  for (const { organizationId, isEnded } of organizations) {
    (isEnded ? ended : open).add(organizationId);
  }
  const decision = authorization.getAllowedActions({
    status: user.status,
    isDelete: user.isDelete,
    openEmploymentOrganizationIds: [...open].sort((a, b) => a - b),
    endedEmploymentOrganizationIds: [...ended].sort((a, b) => a - b),
  }).resign;
  if (!decision.allowed) {
    authorization.denyMutation({
      operationId: "admin.employment.resignUser",
      resourceIdentifier: user.username,
      reason: decision.reason,
    });
  }
}

export async function endEmploymentsForResignation(
  input: {
    user: ResignationTarget;
    authorization?: AdminUserAuthorization;
    auditContext?: AdminAuditContext;
    clock: { nowDate: () => Date };
  },
  participants: Pick<EmploymentParticipants, "employmentStore" | "assignmentStore" | "auditLogWriter" | "userStore">,
) {
  const { user, authorization, auditContext, clock } = input;
  const { employmentStore: employments, userStore } = participants;

  let selectedIds: number[];
  if (authorization?.kind === "scoped") {
    const rows = await employments.getResignationEmployments(user.id);
    const open = rows.filter((row) => isOpenEmploymentStatus(row.status));
    const ended = rows.filter((row) => row.status === EmploymentStatus.Disable);
    assertResignationScope(user, authorization, [
      ...open.map(({ organizationId }) => ({ organizationId, isEnded: false })),
      ...ended.map(({ organizationId }) => ({ organizationId, isEnded: true })),
    ]);
    selectedIds = open.map((row) => row.id);
  } else {
    selectedIds = await employments.getOpenEmploymentIdsByUserId(user.id);
  }
  const selectedEmployments = await employments.lockEmploymentsByIds(selectedIds);
  const lifecycle = createEmploymentLifecycle({ ...participants, clock }, { kind: "admin", auditContext });
  return await lifecycle.resign({
    userId: user.id,
    employments: selectedEmployments,
    recheckScope: () => assertResignationAllowed(userStore, user, authorization),
  });
}

export function buildEmploymentResignUserAudit(
  user: { id: number; username: string; name?: string | null },
  auditContext: AdminAuditContext | undefined,
  changed: boolean,
  endedEmployments: readonly EndedEmployment[],
  eventTime?: Date,
): AuditLogInput {
  return buildAdminResourceAudit(
    "admin.employment.resign_user",
    {
      type: "user",
      id: user.id,
      code: user.username,
    },
    {
      username: user.username,
      resigned: true,
      changed,
      endedEmployments,
    },
    auditContext,
    eventTime,
  );
}
