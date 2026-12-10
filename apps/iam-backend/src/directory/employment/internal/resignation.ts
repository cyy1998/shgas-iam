import {
  type AdminAuditContext,
  buildAdminResourceAudit,
  createAdminAuditWriter,
} from "@backend/directory/admin/audit";
import {
  type EndedEmployment,
  endLockedEmployments,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import type { AdminUserAuthorization } from "@backend/directory/authorization/admin";
import { getEmploymentDate } from "@backend/directory/domain/employment/employment-date";
import { createOrganizationResponsibilityRepository } from "@backend/directory/organization-responsibility/admin-queries";
import { createOrganizationResponsibilityParentLifecycleParticipant } from "@backend/directory/organization-responsibility/parent-lifecycle";
import { createUserFacts, type UserFacts } from "@backend/directory/user/facts";
import type { DbTransaction } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import type { SourceTx } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus, type UserStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { createEmploymentRepository } from "./postgres";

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

export function bindEmploymentResignation(tx: SourceTx) {
  return {
    employmentStore: createEmploymentRepository(tx.db),
    responsibilityParentLifecycle: createOrganizationResponsibilityParentLifecycleParticipant({
      assignmentStore: createOrganizationResponsibilityRepository(tx.db as DbTransaction),
      auditLogWriter: createAdminAuditWriter(createAuditRepository(tx.db)),
    }),
  };
}

export async function endEmploymentsForResignation(
  tx: SourceTx,
  input: {
    user: ResignationTarget;
    authorization?: AdminUserAuthorization;
    auditContext?: AdminAuditContext;
    clock: { nowDate: () => Date };
  },
  participants = bindEmploymentResignation(tx),
) {
  const { user, authorization, auditContext, clock } = input;
  const userFacts = createUserFacts(tx.db);
  const { employmentStore: employments, responsibilityParentLifecycle: responsibilities } = participants;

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
  const selectedAssignments = await responsibilities.lockAssignmentsForEmployments({
    employmentIds: selectedIds,
    command: "end",
  });
  // HR eligibility must account for fact changes observed after the row lock waits.
  await assertResignationAllowed(userFacts, user, authorization);
  const transactionTime = clock.nowDate();
  const changes = await endLockedEmployments(employments, {
    userId: user.id,
    employments: selectedEmployments,
    operationDate: getEmploymentDate(transactionTime),
    endSelectedAssignments: () =>
      responsibilities.endOpenAssignmentsForUserResignation({
        auditContext,
        selectedAssignments,
        endTime: transactionTime,
        userId: user.id,
      }),
  });
  return { ...changes, transactionTime };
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
