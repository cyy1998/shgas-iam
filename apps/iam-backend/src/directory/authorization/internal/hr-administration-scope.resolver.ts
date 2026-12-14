import type { RoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import type { DbClient } from "@backend/platform/db";
import { employments, organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { EmploymentStatus, OrganizationLevel } from "@iam/contracts-core";
import { and, eq, sql } from "drizzle-orm";
import {
  type AdminActiveEmploymentRoles,
  calculateHrAdministrationScope,
  type HrAdministrationScope,
  hrCarrierOrganizationIds,
  preloadedHrCarrierOrganizationIds,
  type ScopeRow,
} from "./hr-administration-scope.policy";

export type { AdminActiveEmploymentRoles, HrAdministrationScope } from "./hr-administration-scope.policy";

export interface HrAdministrationScopeResolver {
  resolveForActor: (
    userId: number,
    options?: { preloadedEmployments?: readonly AdminActiveEmploymentRoles[] },
  ) => Promise<HrAdministrationScope | null>;
}

export interface CreateHrAdministrationScopeResolverDeps {
  db: DbClient;
  roleAssignmentResolver: Pick<RoleAssignmentResolver, "resolveEffectiveRoles">;
  adminClientCodes?: readonly string[];
}

export function createHrAdministrationScopeResolver({
  db,
  roleAssignmentResolver,
  adminClientCodes = ["iam-admin"],
}: CreateHrAdministrationScopeResolverDeps): HrAdministrationScopeResolver {
  const adminClientCodeSet = new Set(adminClientCodes);

  async function loadCarrierOrganizations(userId: number) {
    const employmentRows = await db
      .select({ id: employments.id, organizationId: employments.orgId })
      .from(employments)
      .where(
        and(
          eq(employments.userId, userId),
          sql`${employments.status} = ${sql.raw(String(EmploymentStatus.Enable))} and ${employments.isDelete} = false`,
        ),
      );
    if (employmentRows.length === 0) return [];

    const rolesByEmployment = await roleAssignmentResolver.resolveEffectiveRoles({
      employmentIds: employmentRows.map((employment) => employment.id),
      clientCodes: adminClientCodes,
    });
    return hrCarrierOrganizationIds(
      employmentRows.map(({ id, organizationId }) => ({
        organizationId,
        roles: rolesByEmployment.get(id) ?? [],
      })),
    );
  }

  return {
    async resolveForActor(userId, { preloadedEmployments } = {}) {
      if (adminClientCodeSet.size === 0) return null;
      const carrierOrganizationIds =
        preloadedEmployments === undefined
          ? await loadCarrierOrganizations(userId)
          : preloadedHrCarrierOrganizationIds(preloadedEmployments, adminClientCodeSet);
      if (carrierOrganizationIds.length === 0) return null;

      const scopeRows = await db.execute<ScopeRow>(sql`
        with carrier_roots as materialized (
          select ${organizationClosures.descendantId} as carrier_id, ${organizations.id} as root_id
          from ${organizationClosures}
          join ${organizations} on ${organizationClosures.ancestorId} = ${organizations.id}
          where ${organizationClosures.descendantId} = any(${sql.param(carrierOrganizationIds)}::integer[])
            and ${organizations.level} = ${sql.raw(String(OrganizationLevel.One))}
            and ${organizations.isDelete} = false
        )
        select 'root' as "kind", carrier_id as "carrierOrganizationId", root_id as "organizationId"
        from carrier_roots
        union all
        select 'self', ${organizationClosures.descendantId}, ${organizations.id}
        from ${organizationClosures}
        join ${organizations} on ${organizationClosures.descendantId} = ${organizations.id}
        where ${organizationClosures.descendantId} = any(${sql.param(carrierOrganizationIds)}::integer[])
          and ${organizationClosures.ancestorId} = ${organizationClosures.descendantId}
          and ${organizationClosures.depth} = 0
          and ${organizations.isDelete} = false
        union all
        select distinct 'scope', null::integer, ${organizations.id}
        from ${organizationClosures}
        join ${organizations} on ${organizationClosures.descendantId} = ${organizations.id}
        where ${organizationClosures.ancestorId} in (select root_id from carrier_roots)
          and ${organizations.isDelete} = false
      `);

      return calculateHrAdministrationScope(carrierOrganizationIds, scopeRows);
    },
  };
}
