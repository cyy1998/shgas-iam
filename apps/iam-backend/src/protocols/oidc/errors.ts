import type { RevocationResult } from "@backend/identity/session-kernel/core";
import type { OidcAuthorizationResponse } from "./wire";

export type OidcProtocolErrorReason = "client_auth_rate_limited";

export class OidcProtocolError extends Error {
  constructor(
    readonly errorCode: string,
    readonly description: string,
    readonly status: 400 | 401 | 403 | 429 | 503 = 400,
    readonly response?: OidcAuthorizationResponse,
    readonly clearGlobalSessionCookie = false,
    readonly reason?: OidcProtocolErrorReason,
    readonly retryAfterSeconds?: number,
  ) {
    super(description);
    this.name = "OidcProtocolError";
  }
}

export type OidcCodeConsumption = "not_attempted" | "consumed" | "missing" | "corrupt" | "unknown";
type TokenRevocationStatus = "removed" | "missing" | "unknown";
export type OidcFamilyRevocationStatus = "removed" | "revoked" | "family_revoked" | "missing" | "expired" | "unknown";

export type OidcExchangeEffect =
  | { kind: "none" }
  | { kind: "token_compensated"; status: "removed" | "missing" | "replaced" }
  | { kind: "replay_token_revoked"; status: TokenRevocationStatus }
  | { kind: "code_replay_family_revoked"; status: TokenRevocationStatus; familyStatus: OidcFamilyRevocationStatus }
  | { kind: "replay_family_revoked"; status: OidcFamilyRevocationStatus }
  | {
      kind: "refresh_family_compensated";
      status: "removed" | "missing" | "replaced";
      familyStatus: OidcFamilyRevocationStatus;
    }
  | { kind: "refresh_delivery_retriable" }
  | { kind: "client_session_revoked"; revocation: RevocationResult };

/** Internal operation evidence; transport keeps the standard OAuth error body. */
export class OidcExchangeFailure extends Error {
  readonly failureCode: string;

  constructor(
    readonly failure: unknown,
    readonly consumption: OidcCodeConsumption,
    readonly effect: OidcExchangeEffect,
  ) {
    super("OIDC exchange failed", { cause: failure });
    this.name = "OidcExchangeFailure";
    this.failureCode = classifyOidcFailure(failure);
  }
}

export class OidcStateUnavailableError extends Error {
  constructor(readonly outcome: "unknown" | "corrupt" = "unknown") {
    super("OIDC state unavailable");
    this.name = "OidcStateUnavailableError";
  }
}

function classifyOidcFailure(failure: unknown): string {
  if (failure instanceof OidcProtocolError) return failure.errorCode;
  if (failure instanceof OidcStateUnavailableError) return `state_${failure.outcome}`;
  return "unavailable";
}
