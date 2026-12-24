import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { createLoginContinuation } from "../login-continuation";
import { createOidcAuthorizationContext } from "./continuation";
import { OidcProtocolError } from "./errors";
import { createOidcState } from "./state";

export { OidcProtocolError, OidcStateUnavailableError } from "./errors";

interface OidcContinuationOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  db: import("@backend/identity/session-kernel/postgres").SessionDb;
}

export function createOidcLoginContinuation(options: OidcContinuationOptions) {
  const state = createOidcState(options.db);
  const context = createOidcAuthorizationContext(options, state);
  return {
    forIssuer(issuer: string) {
      return createLoginContinuation(
        context.forIssuer(issuer).inspectLoginContinuation,
        state.bindSession,
        () => new OidcProtocolError("invalid_request", "Login request is invalid or expired"),
      );
    },
  };
}
