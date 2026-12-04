import { API_PREFIX, SSO_CLIENT_CODE } from "@admin/constants/config";
import { type CurrentAdminUser, mapCurrentAdminUser } from "@admin/utils/current-admin-user";
import { CustomSsoSubjectProjectionSchema } from "@iam/contracts-core/custom-sso-wire";
import { UNAUTHORIZED } from "@iam/contracts-core/http";
import { z } from "zod";

const CurrentUserResponseSchema = z.object({ code: z.literal(200), data: CustomSsoSubjectProjectionSchema });

export type CurrentAdminUserLoadResult =
  | { kind: "available"; user: CurrentAdminUser }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" };

export async function loadCurrentAdminUser(): Promise<CurrentAdminUserLoadResult> {
  const response = await fetch(`${API_PREFIX}/sso/user-info`, {
    credentials: "include",
    headers: { Client: SSO_CLIENT_CODE },
  });
  if (response.status === UNAUTHORIZED) return { kind: "unauthenticated" };
  if (!response.ok) return { kind: "unavailable" };
  const body = CurrentUserResponseSchema.parse(await response.json());
  return { kind: "available", user: mapCurrentAdminUser(body.data) };
}
