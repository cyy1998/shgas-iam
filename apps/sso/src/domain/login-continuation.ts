import { CONTINUATION_HANDLE_REGEX } from "@iam/contracts-auth";

export type LoginContinuation =
  | { readonly protocol: "oidc"; readonly handle: string }
  | { readonly protocol: "custom_sso"; readonly handle: string };

export type LoginEntry =
  | { readonly kind: "unsafe" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ready"; readonly continuation: LoginContinuation };

export function parseLoginContinuation(search: string): LoginEntry {
  const params = new URLSearchParams(search);
  const oidcReturn = params.get("oidcReturn");
  const ssoReturn = params.get("ssoReturn");
  if (oidcReturn !== null && ssoReturn !== null) return { kind: "unsafe" };

  const handle = oidcReturn ?? ssoReturn;
  if (!handle) return { kind: "unsafe" };
  if (!CONTINUATION_HANDLE_REGEX.test(handle)) return { kind: "invalid" };
  const protocol = oidcReturn !== null ? "oidc" : "custom_sso";
  return { kind: "ready", continuation: { protocol, handle } };
}

export function loginContinuationQuery({ protocol, handle }: LoginContinuation): string {
  const parameter = protocol === "oidc" ? "oidcReturn" : "ssoReturn";
  return `${parameter}=${encodeURIComponent(handle)}`;
}
