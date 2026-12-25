import { createHash } from "node:crypto";
import type { AdminAuthorizedOperation } from "@backend/directory/authorization/admin";
import { isEndpointPairWithinReadScope } from "@backend/directory/authorization/responsibility-scope";
import { DomainBusinessError, DomainHttpStatus } from "@backend/directory/domain/errors";
import { OPEN_ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_STATUSES } from "@backend/directory/domain/organization-responsibility";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/db";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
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
  constructor(message = "删除目标或关联已变化，请重新预览并确认。") {
    super(message, {
      code: DirectoryErrorCode.DeletionPreviewExpired,
      httpStatus: DomainHttpStatus.Conflict,
    });
  }
}

function rethrowLockConflict(error: unknown): never {
  if (extractPostgresError(error)?.code === "55P03") {
    throw new DeletionPreviewExpiredError("关联记录正在变更，请稍后重新预览并确认。");
  }
  throw error;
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

type DeletionPhase = "preview" | "confirm";

async function readDelegations(db: SqlSession, orgId: number, phase: DeletionPhase) {
  const query = db
    .select({
      id: delegation.id,
      status: delegation.status,
      startTime: delegation.startTime,
      endTime: delegation.endTime,
      delegatorId: delegation.delegatorUserId,
      delegator: users.username,
      delegatorName: users.name,
      delegateeId: delegation.delegateeUserId,
      delegatee: recipient.username,
      delegateeName: recipient.name,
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
    .orderBy(delegation.id);
  if (phase === "preview") return query;
  return query.for("update", { of: delegation, noWait: true }).catch(rethrowLockConflict);
}

export function previewDeletionImpact<T extends DeletionTarget>(
  uow: SourceUnitOfWork,
  authorization: AdminAuthorizedOperation,
  readTarget: (tx: SourceTx) => Promise<T>,
) {
  return uow.transaction(async (tx) => {
    await tx.db.execute(sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`);
    const target = await readTarget(tx);
    return readDeletionImpact(tx.db, target, authorization, "preview");
  });
}

export async function readDeletionImpact<T extends DeletionTarget>(
  db: SqlSession,
  target: T,
  authorization: AdminAuthorizedOperation,
  phase: DeletionPhase,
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
  const employmentQuery = db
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
    .orderBy(employment.id);
  const employments =
    phase === "preview"
      ? await employmentQuery
      : await employmentQuery.for("update", { of: employment, noWait: true }).catch(rethrowLockConflict);
  const employmentIds = employments.map((row) => row.id);
  const assignmentQuery = db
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
    .orderBy(assignment.id);
  const assignments =
    phase === "preview"
      ? await assignmentQuery
      : await assignmentQuery.for("update", { of: assignment, noWait: true }).catch(rethrowLockConflict);
  const delegations = target.kind === "organization" ? await readDelegations(db, target.id, phase) : [];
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
  const includesOwnEmployment = employments.some((row) => row.userId === authorization.actorUserId);
  const impact = { target, employments, assignments, delegations, includesOwnEmployment };
  const version = createHash("sha256").update(JSON.stringify(impact)).digest("hex");
  return { state: "ready", ...impact, version } as const;
}
