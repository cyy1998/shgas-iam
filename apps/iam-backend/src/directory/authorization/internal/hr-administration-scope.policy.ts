export interface AdminActiveEmploymentRoles {
  readonly organizationId: number;
  readonly roles: readonly { readonly roleCode: string; readonly clientCode: string | null }[];
}

export interface HrAdministrationScope {
  rootOrganizationIds: readonly number[];
  organizationIds: readonly number[];
}

export type ScopeRow =
  | { kind: "root"; carrierOrganizationId: number; organizationId: number }
  | { kind: "self"; carrierOrganizationId: number; organizationId: number }
  | { kind: "scope"; carrierOrganizationId: null; organizationId: number };

const HR_ADMIN_ROLE_CODE = "iam:hr-admin";

interface ClientScopedEmployment {
  organizationId: number;
  roles: readonly { roleCode: string }[];
}

export function hrCarrierOrganizationIds(employments: readonly ClientScopedEmployment[]) {
  return uniqueSorted(
    employments
      .filter(({ roles }) => roles.some(({ roleCode }) => roleCode === HR_ADMIN_ROLE_CODE))
      .map(({ organizationId }) => organizationId),
  );
}

export function preloadedHrCarrierOrganizationIds(
  employments: readonly AdminActiveEmploymentRoles[],
  adminClients: ReadonlySet<string>,
) {
  return hrCarrierOrganizationIds(
    employments.map(({ organizationId, roles }) => ({
      organizationId,
      roles: roles.filter(({ clientCode }) => clientCode !== null && adminClients.has(clientCode)),
    })),
  );
}

export function calculateHrAdministrationScope(
  carrierOrganizationIds: readonly number[],
  scopeRows: readonly ScopeRow[],
): HrAdministrationScope | null {
  if (carrierOrganizationIds.length === 0) return null;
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

  const rootOrganizationIds = uniqueSorted(carrierOrganizationIds.flatMap((id) => [...(rootsByCarrier.get(id) ?? [])]));
  if (rootOrganizationIds.some((id) => !orgIdSet.has(id)) || carrierOrganizationIds.some((id) => !orgIdSet.has(id))) {
    return null;
  }

  return { rootOrganizationIds, organizationIds: [...orgIdSet].sort((left, right) => left - right) };
}

function uniqueSorted(values: readonly number[]) {
  return [...new Set(values)].sort((left, right) => left - right);
}
