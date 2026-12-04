import { API_PREFIX, SSO_CLIENT_CODE } from "@admin/constants/config";
import { redirectToLogin } from "@admin/utils/auth";
import { UNAUTHORIZED } from "@iam/contracts-core/http";
import type { AppRouter } from "@iam/contracts-directory/admin-router";
import { createTRPCClient, httpBatchLink } from "@trpc/client";

export async function adminRpcFetch(input: RequestInfo | URL, init?: RequestInit) {
  const response = await fetch(input, {
    ...init,
    credentials: "include",
    headers: { ...(init?.headers ?? {}), Client: SSO_CLIENT_CODE },
  });
  if (response.status === UNAUTHORIZED) {
    redirectToLogin();
    return new Promise<Response>(() => {});
  }
  return response;
}
export const apiClient = createTRPCClient<AppRouter>({
  links: [httpBatchLink({ url: `${API_PREFIX}/rpc`, fetch: adminRpcFetch })],
});
export type { AppRouter };
