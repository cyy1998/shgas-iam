import type { AdminEmploymentAuthorization, HrAdministrationScope } from "@backend/directory/authorization/admin";
import { createAdminAuthorizationPolicy } from "@backend/directory/authorization/admin";

const hrActor = {
  userId: 7,
  username: "hradmin",
  roles: ["iam:hr-admin"],
} as const;

export async function createTestHrEmploymentAuthorization(input: {
  organizationIds: readonly number[];
  rootOrganizationIds?: readonly number[];
  denyMutation?: AdminEmploymentAuthorization["denyMutation"];
}) {
  const scope: HrAdministrationScope = {
    rootOrganizationIds: input.rootOrganizationIds ?? input.organizationIds,
    organizationIds: input.organizationIds,
  };
  const policy = createAdminAuthorizationPolicy({
    hrAdministrationScopeResolver: { resolveForActor: async () => scope },
    logger: { warn: () => undefined },
  });
  const authorization = await policy.getEmploymentAuthorization(hrActor, scope);
  return input.denyMutation === undefined ? authorization : { ...authorization, denyMutation: input.denyMutation };
}
