import { createLoginContinuation, type LoginOptions } from "../login-continuation";
import { createOidcAuthorizationContext } from "./continuation";
import { OidcProtocolError } from "./errors";
import { createOidcState } from "./state";

export { OidcProtocolError, OidcStateUnavailableError } from "./errors";

export function createOidcLoginContinuation(options: LoginOptions) {
  const state = createOidcState(options.db);
  return {
    forIssuer(issuer: string) {
      return createLoginContinuation(
        createOidcAuthorizationContext(options, state, issuer).inspectLoginContinuation,
        state.bindSession,
        () => new OidcProtocolError("invalid_request", "Login request is invalid or expired"),
      );
    },
  };
}
