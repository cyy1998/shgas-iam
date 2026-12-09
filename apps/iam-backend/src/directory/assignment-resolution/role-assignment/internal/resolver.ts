import type { DbClient } from "@backend/platform/db";
import {
  clients,
  employments,
  organizationClosures,
  organizations,
  positions,
  roleInclusions,
  roles,
} from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import {
  EmploymentStatus,
  OrganizationStatus,
  PositionStatus,
  RoleAssignmentTargetType,
  RoleStatus,
} from "@iam/contracts-core";
import { and, eq, getTableName, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { EffectiveRole, EffectiveRoleDetail, ResolveEffectiveRolesInput, RoleAssignmentResolver } from "../index";

type EmploymentRoleRow<Role extends EffectiveRole> = Role & { employmentId: number };

const assignmentOrganization = alias(organizations, "role_resolution_assignment_organization");
const employmentTarget = sql.raw(`'${RoleAssignmentTargetType.Employment}'`);
const positionTarget = sql.raw(`'${RoleAssignmentTargetType.Position}'`);
const organizationTarget = sql.raw(`'${RoleAssignmentTargetType.Organization}'`);
const activeEmployment = sql`${employments.status} = ${sql.raw(String(EmploymentStatus.Enable))}
  and ${employments.isDelete} = false`;
const activeRole = sql`${roles.status} = ${sql.raw(String(RoleStatus.Enable))} and ${roles.isDelete} = false`;
const organizationAssignmentInheritance = sql`(${organizationClosures.depth} = 0
  or (${organizationClosures.depth} > 0 and ${roleAssignments.includeDescendants} = true))`;

export function createResolver(db: DbClient): RoleAssignmentResolver {
  return {
    async resolveEffectiveRoles(input) {
      const employmentIds = unique(input.employmentIds);
      if (employmentIds.length === 0) return new Map();
      if (input.clientCodes?.length === 0) return groupEffectiveRoles(employmentIds, []);
      return groupEffectiveRoles(employmentIds, await loadEffectiveRoles(db, { ...input, employmentIds }, false));
    },
    async resolveEffectiveRoleDetails(input) {
      const employmentIds = unique(input.employmentIds);
      if (employmentIds.length === 0) return new Map();
      if (input.clientCodes?.length === 0) return groupEffectiveRoles(employmentIds, []);
      return groupEffectiveRoles(employmentIds, await loadEffectiveRoles(db, { ...input, employmentIds }, true));
    },
    async resolveAffectedUserIds(input) {
      const roleIds = unique(input.roleIds);
      if (roleIds.length === 0) return [];

      const rows = await loadAffectedUsers(db, roleIds);
      return rows.map(({ userId }) => userId);
    },
  };
}

// Reverse impact includes inactive Roles and assignment targets so a status change
// still reaches users who may hold the old published grant.
async function loadAffectedUsers(db: DbClient, roleIds: number[]) {
  const affectedAssignment = sql`${roleAssignments.roleId} in (select role_id from affected_roles)`;
  return await db.execute<{ userId: number }>(sql`
    with recursive affected_roles(role_id) as materialized (
      select unnest(${sql.param(roleIds)}::integer[])
      union
      select ${roleInclusions.containerRoleId}
      from affected_roles
      join ${roleInclusions} on ${roleInclusions.memberRoleId} = affected_roles.role_id
    )
    select user_id as "userId"
    from (
      select ${employments.userId}
      from ${roleAssignments}
      join ${employments} on ${employments.id} = ${roleAssignments.targetId}
      where ${roleAssignments.targetType} = ${employmentTarget} and ${affectedAssignment} and ${activeEmployment}
      union
      select ${employments.userId}
      from ${roleAssignments}
      join ${employments} on ${employments.posId} = ${roleAssignments.targetId}
      where ${roleAssignments.targetType} = ${positionTarget} and ${affectedAssignment} and ${activeEmployment}
      union
      select ${employments.userId}
      from ${roleAssignments}
      join ${organizationClosures} on ${organizationClosures.ancestorId} = ${roleAssignments.targetId}
      join ${employments} on ${employments.orgId} = ${organizationClosures.descendantId}
      where ${roleAssignments.targetType} = ${organizationTarget} and ${affectedAssignment} and ${activeEmployment}
        and ${organizationAssignmentInheritance}
    ) as affected_users(user_id)
    order by user_id
  `);
}

function loadEffectiveRoles(
  db: DbClient,
  input: ResolveEffectiveRolesInput,
  includeDetails: false,
): Promise<readonly EmploymentRoleRow<EffectiveRole>[]>;
function loadEffectiveRoles(
  db: DbClient,
  input: ResolveEffectiveRolesInput,
  includeDetails: true,
): Promise<readonly EmploymentRoleRow<EffectiveRoleDetail>[]>;
async function loadEffectiveRoles(
  db: DbClient,
  { employmentIds, clientId, clientCodes }: ResolveEffectiveRolesInput,
  includeDetails: boolean,
): Promise<readonly EmploymentRoleRow<EffectiveRole | EffectiveRoleDetail>[]> {
  const clientFilter = and(
    clientId === undefined ? undefined : eq(roles.clientId, clientId),
    clientCodes === undefined ? undefined : sql`${clients.clientCode} = any(${sql.param(clientCodes)}::text[])`,
  );
  return await db.execute<EmploymentRoleRow<EffectiveRole | EffectiveRoleDetail>>(sql`
    with recursive target_employments as materialized (
      select ${employments.id} as employment_id, ${employments.posId} as pos_id, ${employments.orgId} as org_id,
        (${positions.status} = ${sql.raw(String(PositionStatus.Enable))} and ${positions.isDelete} = false) as pos_active
      from ${employments}
      join ${positions} on ${positions.id} = ${employments.posId}
      join ${organizations} on ${organizations.id} = ${employments.orgId}
      where ${employments.id} = any(${sql.param(employmentIds)}::integer[]) and ${activeEmployment}
    ),
    effective(employment_id, role_id) as (
      (
        select te.employment_id, ${roles.id}
        from target_employments te
        join ${roleAssignments} on ${roleAssignments.targetType} = ${employmentTarget}
          and ${roleAssignments.targetId} = te.employment_id
        join ${roles} on ${roles.id} = ${roleAssignments.roleId} and ${activeRole}
        union
        select te.employment_id, ${roles.id}
        from target_employments te
        join ${roleAssignments} on ${roleAssignments.targetType} = ${positionTarget}
          and ${roleAssignments.targetId} = te.pos_id
        join ${roles} on ${roles.id} = ${roleAssignments.roleId} and ${activeRole}
        where te.pos_active
        union
        select te.employment_id, ${roles.id}
        from target_employments te
        join ${organizationClosures} on ${organizationClosures.descendantId} = te.org_id
        join ${roleAssignments} on ${roleAssignments.targetType} = ${organizationTarget}
          and ${roleAssignments.targetId} = ${organizationClosures.ancestorId}
        join ${organizations} as ${sql.identifier(getTableName(assignmentOrganization))}
          on ${assignmentOrganization.id} = ${roleAssignments.targetId}
        join ${roles} on ${roles.id} = ${roleAssignments.roleId} and ${activeRole}
        where ${assignmentOrganization.status} = ${sql.raw(String(OrganizationStatus.Enable))}
          and ${assignmentOrganization.isDelete} = false and ${organizationAssignmentInheritance}
      )
      union
      select effective.employment_id, ${roleInclusions.memberRoleId}
      from effective
      join ${roleInclusions} on ${roleInclusions.containerRoleId} = effective.role_id
      join ${roles} on ${roles.id} = ${roleInclusions.memberRoleId} and ${activeRole}
    )
    select effective.employment_id as "employmentId", ${roles.id}, ${roles.roleCode} as "roleCode"
      ${includeDetails ? sql`, ${roles.roleName} as "roleName", ${roles.clientId} as "clientId", ${clients.clientCode} as "clientCode"` : sql.empty()}
    from effective
    join ${roles} on ${roles.id} = effective.role_id
    ${includeDetails || clientCodes !== undefined ? sql`left join ${clients} on ${clients.id} = ${roles.clientId} and ${clients.isDelete} = false` : sql.empty()}
    ${clientFilter === undefined ? sql.empty() : sql`where ${clientFilter}`}
  `);
}

function groupEffectiveRoles<Role extends EffectiveRole>(
  employmentIds: readonly number[],
  rows: readonly EmploymentRoleRow<Role>[],
) {
  const result = new Map<number, Omit<EmploymentRoleRow<Role>, "employmentId">[]>(employmentIds.map((id) => [id, []]));
  for (const { employmentId, ...role } of rows) result.get(employmentId)?.push(role);
  for (const roles of result.values()) roles.sort(compareEffectiveRoles);
  return result;
}

function compareEffectiveRoles(left: EffectiveRole, right: EffectiveRole) {
  if (left.roleCode < right.roleCode) return -1;
  if (left.roleCode > right.roleCode) return 1;
  return left.id - right.id;
}

function unique(values: readonly number[]) {
  return [...new Set(values)];
}
