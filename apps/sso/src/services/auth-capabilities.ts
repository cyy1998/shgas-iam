import { type AuthCapabilities, AuthCapabilitiesSchema } from "@iam/contracts-auth";
import { API_PREFIX } from "@sso/constants/config";

export async function fetchAuthCapabilities(signal?: AbortSignal): Promise<AuthCapabilities> {
  const disabled: AuthCapabilities = { wechatQrEnabled: false };
  try {
    const response = await fetch(`${API_PREFIX}/auth/capabilities`, { credentials: "same-origin", signal });
    if (!response.ok) return disabled;

    const body: unknown = await response.json();
    const data = typeof body === "object" && body !== null && "data" in body ? body.data : undefined;
    const parsed = AuthCapabilitiesSchema.safeParse(data ?? body);
    return parsed.success && !signal?.aborted ? parsed.data : disabled;
  } catch {
    return disabled;
  }
}
