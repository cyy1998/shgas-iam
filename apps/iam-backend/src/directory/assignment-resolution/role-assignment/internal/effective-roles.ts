import type { EffectiveRole } from "../types";

export type EmploymentRoleRow<Role extends EffectiveRole> = Role & { employmentId: number };

export function groupEffectiveRoles<Role extends EffectiveRole>(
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
