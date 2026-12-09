import type {
  EffectiveRoleDetail,
  RoleAssignmentResolver,
} from "@backend/directory/assignment-resolution/role-assignment";
import type { DbClient } from "@backend/platform/db";
import { employments, organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { EmploymentStatus, OrganizationLevel } from "@iam/contracts-core";
import { and, eq, sql } from "drizzle-orm";

export interface AdminActiveEmploymentRoles {
  readonly organizationId: number;
  readonly roles: readonly Pick<EffectiveRoleDetail, "roleCode" | "clientCode">[];
}

export interface HrAdministrationScope {
  rootOrganizationIds: readonly number[];
  organizationIds: readonly number[];
}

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

type ScopeRow =
  | { kind: "root"; carrierOrganizationId: number; organizationId: number }
  | { kind: "self"; carrierOrganizationId: number; organizationId: number }
  | { kind: "scope"; carrierOrganizationId: null; organizationId: number };

const HR_ADMIN_ROLE_CODE = "iam:hr-admin";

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
    return employmentRows
      .filter(({ id }) => rolesByEmployment.get(id)?.some((role) => role.roleCode === HR_ADMIN_ROLE_CODE))
      .map((employment) => employment.organizationId);
  }

  return {
    async resolveForActor(userId, { preloadedEmployments } = {}) {
      if (adminClientCodeSet.size === 0) return null;
      const carrierOrganizationIds = uniqueSorted(
        preloadedEmployments === undefined
          ? await loadCarrierOrganizations(userId)
          : preloadedEmployments
              .filter(({ roles }) =>
                roles.some(
                  ({ roleCode, clientCode }) =>
                    roleCode === HR_ADMIN_ROLE_CODE && clientCode !== null && adminClientCodeSet.has(clientCode),
                ),
              )
              .map((employment) => employment.organizationId),
      );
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

      const rootsByCarrier = new Map<number, Set<number>>();
      const selfClosureCarrierIds = new Set<number>();
      const orgIdSet = new Set<number>();
      for (const row of scopeRows) {
        if (row.kind === "scope") {
          orgIdSet.add(row.organizationId);
        } else if (row.kind === "self") {
          selfClosureCarrierIds.add(row.carrierOrganizationId);
        } else {
          const roots = rootsByCarrier.get(row.carrierOrganizationId) ?? new Set<number>();
          roots.add(row.organizationId);
          rootsByCarrier.set(row.carrierOrganizationId, roots);
        }
      }
      if (carrierOrganizationIds.some((id) => rootsByCarrier.get(id)?.size !== 1 || !selfClosureCarrierIds.has(id))) {
        return null;
      }

      const rootOrganizationIds = uniqueSorted(
        carrierOrganizationIds.flatMap((id) => [...(rootsByCarrier.get(id) ?? [])]),
      );
      if (
        rootOrganizationIds.some((id) => !orgIdSet.has(id)) ||
        carrierOrganizationIds.some((id) => !orgIdSet.has(id))
      ) {
        return null;
      }

      return { rootOrganizationIds, organizationIds: [...orgIdSet].sort((left, right) => left - right) };
    },
  };
}

function uniqueSorted(values: readonly number[]) {
  return [...new Set(values)].sort((left, right) => left - right);
}
