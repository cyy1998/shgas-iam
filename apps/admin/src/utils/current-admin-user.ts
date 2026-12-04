import type { CustomSsoSubjectProjection } from "@iam/contracts-core/custom-sso-wire";

export type CurrentAdminUser = {
  username: string;
  name: string;
  roles: string[];
};

export function mapCurrentAdminUser(projection: CustomSsoSubjectProjection): CurrentAdminUser {
  return {
    username: projection.profile?.username ?? "",
    name: projection.profile?.name ?? "",
    roles: [...(projection.authorization?.roles ?? [])],
  };
}
