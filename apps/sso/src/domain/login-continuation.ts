import { CONTINUATION_HANDLE_REGEX } from "@iam/contracts-auth";

const protocols = ["oidc", "custom_sso"] as const;
type Protocol = (typeof protocols)[number];

const routes = {
  oidc: { parameter: "oidcReturn", prefix: "/oidc", guardEnvelope: false },
  custom_sso: { parameter: "ssoReturn", prefix: "/sso", guardEnvelope: true },
} satisfies Record<Protocol, { parameter: string; prefix: string; guardEnvelope: boolean }>;

export type LoginContinuation = { readonly protocol: Protocol; readonly handle: string };

export type LoginEntry =
  | { readonly kind: "unsafe" }
  | { readonly kind: "invalid" }
  | { readonly kind: "ready"; readonly continuation: LoginContinuation };

export function parseLoginContinuation(search: string): LoginEntry {
  const params = new URLSearchParams(search);
  const [protocol, other] = protocols.filter((key) => params.has(routes[key].parameter));
  if (!protocol || other) return { kind: "unsafe" };

  const [handle, duplicate] = params.getAll(routes[protocol].parameter);
  if (!handle || duplicate !== undefined) return { kind: "unsafe" };
  if (!CONTINUATION_HANDLE_REGEX.test(handle)) return { kind: "invalid" };
  return { kind: "ready", continuation: { protocol, handle } };
}

export type LoginHandles = { oidcReturn?: string; ssoReturn?: never } | { ssoReturn?: string; oidcReturn?: never };

export function loginHandles({ protocol, handle }: LoginContinuation): LoginHandles {
  return protocol === "oidc" ? { oidcReturn: handle } : { ssoReturn: handle };
}

export function loginContinuationQuery({ protocol, handle }: LoginContinuation): string {
  return `${routes[protocol].parameter}=${encodeURIComponent(handle)}`;
}

export function loginGuardTarget(continuation: LoginContinuation) {
  const { prefix, guardEnvelope } = routes[continuation.protocol];
  return { url: `${prefix}/login-guard?${loginContinuationQuery(continuation)}`, guardEnvelope };
}

export function loginResumeUrl(continuation: LoginContinuation) {
  return `${routes[continuation.protocol].prefix}/resume?${loginContinuationQuery(continuation)}`;
}
