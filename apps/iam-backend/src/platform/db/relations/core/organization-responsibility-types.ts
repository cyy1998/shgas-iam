import type { RelationsConfig, RelationsHelper } from "../types";

export function organizationResponsibilityTypesRelations(r: RelationsHelper) {
  return {
    organizationResponsibilityTypes: {
      assignments: r.many.organizationResponsibilityAssignments({
        from: r.organizationResponsibilityTypes.code,
        to: r.organizationResponsibilityAssignments.typeCode,
      }),
    },
  } satisfies RelationsConfig;
}
