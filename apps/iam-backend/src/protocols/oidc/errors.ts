import type { RevocationResult } from "@backend/identity/session-kernel";
import type { OidcAuthorizationResponse } from "./wire";

export class OidcProtocolError extends Error {
  constructor(
    readonly errorCode: string,
    readonly description: string,
    readonly status: 400 | 401 | 503 = 400,
    readonly response?: OidcAuthorizationResponse,
    readonly clearGlobalSessionCookie = false,
  ) {
    super(description);
    this.name = "OidcProtocolError";
  }
}

export type OidcCodeConsumption = "not_attempted" | "consumed" | "missing" | "unknown";

export type OidcExchangeEffect =
  | { kind: "none" }
  | { kind: "token_compensated"; status: "removed" | "missing" | "replaced" | "unknown" }
  | { kind: "replay_token_revoked"; status: "removed" | "missing" | "unknown" }
  | { kind: "client_session_revoked"; revocation: RevocationResult };

/** Internal operation evidence; transport keeps the standard OAuth error body. */
export class OidcExchangeFailure extends Error {
  constructor(
    readonly failure: unknown,
    readonly consumption: OidcCodeConsumption,
    readonly effect: OidcExchangeEffect,
  ) {
    super("OIDC exchange failed", { cause: failure });
    this.name = "OidcExchangeFailure";
  }
}

export class OidcStateUnavailableError extends Error {
  constructor(readonly outcome: "unknown" | "corrupt" = "unknown") {
    super("OIDC state unavailable");
    this.name = "OidcStateUnavailableError";
  }
}
