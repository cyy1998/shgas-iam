import { getAdminCapabilitySummary } from "@admin/services/authorization";
import { loadCurrentAdminUser } from "@admin/services/current-user";
import { redirectToLogin } from "@admin/utils/auth";
import type { CurrentAdminUser } from "@admin/utils/current-admin-user";
import type { AdminCapabilitySummary } from "@iam/contracts-directory";
import { useRouteLoaderData } from "react-router";

type AdminSession =
  | { userLoadFailed: true; currentUser?: never; capabilities?: never }
  | { userLoadFailed: false; currentUser: CurrentAdminUser; capabilities?: AdminCapabilitySummary };

export const adminSessionRouteId = "admin-session";

export async function loadAdminSession(): Promise<AdminSession> {
  let result: Awaited<ReturnType<typeof loadCurrentAdminUser>>;
  try {
    result = await loadCurrentAdminUser();
  } catch {
    return { userLoadFailed: true };
  }

  if (result.kind === "unauthenticated") {
    redirectToLogin();
    return new Promise(() => {});
  }
  if (result.kind !== "available") return { userLoadFailed: true };

  const currentUser = result.user;
  try {
    return { userLoadFailed: false, currentUser, capabilities: await getAdminCapabilitySummary() };
  } catch {
    return { userLoadFailed: false, currentUser };
  }
}

export function useAdminSession() {
  const session = useRouteLoaderData<typeof loadAdminSession>(adminSessionRouteId);
  if (!session) throw new Error("Admin session loader is missing");
  return session;
}
