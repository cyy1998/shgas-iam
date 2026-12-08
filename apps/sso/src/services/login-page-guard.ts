import { LoginPageGuardDecision, type LoginPageGuardResult } from "@iam/contracts-auth";
import { UNAUTHORIZED } from "@iam/contracts-core/http";
import { type LoginContinuation, loginContinuationQuery } from "./login-continuation";

export type LoginGuardApplication = Readonly<Pick<LoginPageGuardResult, "clientCode" | "clientName">>;

export type LoginPageGuardOutcome =
  | { readonly status: "continue" }
  | {
      readonly status: "login";
      readonly verified: boolean;
      readonly application: LoginGuardApplication | null;
      readonly reauth: boolean;
    }
  | { readonly status: "invalid_request" }
  | { readonly status: "unavailable" };

function getProperty(value: unknown, property: string): unknown {
  if (typeof value !== "object" || value === null) return undefined;
  return Reflect.get(value, property);
}

function parseGuardResult(value: unknown): LoginPageGuardOutcome {
  const decision = getProperty(value, "decision");
  const clientCode = getProperty(value, "clientCode");
  const clientName = getProperty(value, "clientName");
  if (typeof clientCode !== "string" || typeof clientName !== "string") return { status: "unavailable" };
  if (decision === LoginPageGuardDecision.Continue) return { status: "continue" };
  if (decision === LoginPageGuardDecision.Login) {
    return {
      status: "login",
      verified: true,
      application: { clientCode, clientName },
      reauth: getProperty(value, "reauth") === true,
    };
  }
  return { status: "unavailable" };
}

export async function checkLoginPageGuard(
  continuation: LoginContinuation,
  signal?: AbortSignal,
): Promise<LoginPageGuardOutcome> {
  const isOidc = continuation.protocol === "oidc";
  const path = isOidc ? "/oidc/login-guard" : "/sso/login-guard";
  try {
    const response = await fetch(`${path}?${loginContinuationQuery(continuation)}`, {
      credentials: "include",
      signal,
    });
    if (response.status === UNAUTHORIZED) return { status: "login", verified: false, application: null, reauth: false };
    if (!response.ok) {
      return { status: response.status >= 400 && response.status < 500 ? "invalid_request" : "unavailable" };
    }
    const body: unknown = await response.json();
    return parseGuardResult(isOidc ? body : getProperty(body, "data"));
  } catch {
    return { status: "unavailable" };
  }
}
