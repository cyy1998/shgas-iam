import { createHash } from "node:crypto";
import type { AdminAuthorizedOperation } from "@backend/directory/authorization/admin";
import { isEndpointPairWithinReadScope } from "@backend/directory/authorization/responsibility-scope";
import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain/errors";
import { OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES } from "@backend/directory/domain/organization-responsibility";
import type { SqlSession } from "@backend/platform/db";
import {
  organizationResponsibilityAssignments as assignment,
  clients,
  clientDelegations as delegation,
  employments as employment,
  organizations,
  positions,
  organizationResponsibilityTypes as types,
  users,
} from "@backend/platform/db/schema/public";
import { AuthzForbiddenError } from "@backend/platform/runtime/errors";
import {
  ClientDelegationStatus,
  OPEN_EMPLOYMENT_STATUSES,
  type OrganizationStatus,
  type PositionStatus,
} from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { and, eq, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

export type DeletionTarget = { id: number; code: string; name: string; updateTime: Date } & (
  | { kind: "organization"; status: OrganizationStatus }
  | { kind: "position"; status: PositionStatus }
);

export class DeletionPreviewExpiredError extends DomainBusinessError {
  constructor() {
    super("删除目标或关联已变化，请重新预览并确认。", {
      code: DirectoryErrorCode.DeletionPreviewExpired,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

const holder = {
  userId: employment.userId,
  name: users.name,
  username: users.username,
  orgId: employment.orgId,
  orgCode: organizations.orgCode,
  orgName: organizations.orgName,
  posId: employment.posId,
  posCode: positions.posCode,
  posName: positions.posName,
};

const destination = alias(organizations, "assignment_destination");
const recipient = alias(users, "delegation_recipient");

async function lockDelegations(db: SqlSession, orgId: number) {
  return db
    .select({
      id: delegation.id,
      status: delegation.status,
      startTime: delegation.startTime,
      endTime: delegation.endTime,
      delegatorId: delegation.delegatorUserId,
      delegator: users.username,
      delegateeId: delegation.delegateeUserId,
      delegatee: recipient.username,
      clientId: delegation.clientId,
      clientCode: clients.clientCode,
      clientName: clients.clientName,
      updateTime: delegation.updateTime,
    })
    .from(delegation)
    .leftJoin(users, eq(users.id, delegation.delegatorUserId))
    .leftJoin(recipient, eq(recipient.id, delegation.delegateeUserId))
    .leftJoin(clients, eq(clients.id, delegation.clientId))
    .where(and(eq(delegation.organizationScopeId, orgId), ne(delegation.status, ClientDelegationStatus.Disable)))
    .orderBy(delegation.id)
    .for("update", { of: delegation });
}

export async function lockDeletionImpact<T extends DeletionTarget>(
  db: SqlSession,
  target: T,
  authorization: AdminAuthorizedOperation,
) {
  if (target.kind === "position" && !authorization.isFullAdmin) throw new AuthzForbiddenError("无管理端操作权限");
  if (target.kind === "organization") {
    const children = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(and(eq(organizations.parentId, target.id), eq(organizations.isDelete, false)))
      .limit(1);
    if (children.length) return { state: "blocked", target, reason: "children" } as const;
  }
  const employments = await db
    .select({
      ...holder,
      id: employment.id,
      status: employment.status,
      isPrimary: employment.isPrimary,
      startTime: employment.startTime,
      endTime: employment.endTime,
      updateTime: employment.updateTime,
      isDelete: employment.isDelete,
    })
    .from(employment)
    .leftJoin(users, eq(users.id, employment.userId))
    .leftJoin(organizations, eq(organizations.id, employment.orgId))
    .leftJoin(positions, eq(positions.id, employment.posId))
    .where(
      and(
        eq(target.kind === "organization" ? employment.orgId : employment.posId, target.id),
        eq(employment.isDelete, false),
        inArray(employment.status, OPEN_EMPLOYMENT_STATUSES),
      ),
    )
    .orderBy(employment.id)
    .for("update", { of: employment });
  const employmentIds = employments.map((row) => row.id);
  const assignments = await db
    .select({
      ...holder,
      id: assignment.id,
      employmentId: assignment.employmentId,
      typeCode: assignment.typeCode,
      typeName: types.name,
      targetOrganizationId: assignment.targetOrganizationId,
      targetOrgCode: destination.orgCode,
      targetOrgName: destination.orgName,
      status: assignment.status,
      startTime: assignment.startTime,
      endTime: assignment.endTime,
      updateTime: assignment.updateTime,
    })
    .from(assignment)
    .leftJoin(employment, eq(employment.id, assignment.employmentId))
    .leftJoin(users, eq(users.id, employment.userId))
    .leftJoin(organizations, eq(organizations.id, employment.orgId))
    .leftJoin(positions, eq(positions.id, employment.posId))
    .leftJoin(destination, eq(destination.id, assignment.targetOrganizationId))
    .leftJoin(types, eq(types.code, assignment.typeCode))
    .where(
      and(
        inArray(assignment.status, OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES),
        or(
          sql`${assignment.employmentId} = any(${sql.param(employmentIds)}::integer[])`,
          target.kind === "organization" ? eq(assignment.targetOrganizationId, target.id) : undefined,
        ),
      ),
    )
    .orderBy(assignment.id)
    .for("update", { of: assignment });
  const delegations = target.kind === "organization" ? await lockDelegations(db, target.id) : [];
  const { readScope } = authorization.organizationResponsibility();
  const employmentScope = authorization.employment();
  if (
    (employments.length > 0 && !authorization.decideOperation("admin.employment.end").allowed) ||
    (assignments.length > 0 &&
      !authorization.decideOperation("admin.organizationResponsibility.endAssignment").allowed) ||
    (delegations.length > 0 && !authorization.decideOperation("admin.delegation.update").allowed) ||
    employments.some((row) => !employmentScope.isOrganizationInScope(row.orgId)) ||
    assignments.some(
      (row) =>
        row.orgId === null ||
        !isEndpointPairWithinReadScope({
          readScope,
          holderOrganizationId: row.orgId,
          targetOrganizationId: row.targetOrganizationId,
        }),
    )
  )
    return { state: "blocked", target, reason: "restricted" } as const;
  const impact = { target, employments, assignments, delegations };
  const version = createHash("sha256").update(JSON.stringify(impact)).digest("hex");
  return { state: "ready", ...impact, version } as const;
}
