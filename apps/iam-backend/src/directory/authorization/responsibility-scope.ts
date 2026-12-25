import type { OrganizationResponsibilityReadScope } from "./admin";

export function isEndpointPairWithinReadScope(input: {
  readScope: OrganizationResponsibilityReadScope;
  holderOrganizationId: number;
  targetOrganizationId: number;
}) {
  return (
    input.readScope.kind === "full" ||
    (input.readScope.organizationIds.includes(input.holderOrganizationId) &&
      input.readScope.organizationIds.includes(input.targetOrganizationId))
  );
}
