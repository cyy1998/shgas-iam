import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { createOidcAuthorizationContext } from "./continuation";
import { OidcProtocolError } from "./errors";
import { createOidcState } from "./state";
import type { OidcContinuation } from "./wire";

export { OidcProtocolError, OidcStateUnavailableError } from "./errors";

interface OidcContinuationOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  db: import("@backend/identity/session-kernel/postgres").SessionDb;
}

export function createOidcLoginContinuation(options: OidcContinuationOptions) {
  const state = createOidcState(options.db);
  const context = createOidcAuthorizationContext(options, state);
  function bindSession(handle: string, binding: string, saved: OidcContinuation) {
    return async (userSessionId: string, tx?: OidcContinuationOptions["db"]) => {
      if (!(await state.bindSession(handle, binding, saved, userSessionId, tx)))
        throw new OidcProtocolError("invalid_request", "Login request is invalid or expired");
    };
  }
  return {
    forIssuer(issuer: string) {
      const { inspectLoginContinuation, continuation, inspectSession } = context.forIssuer(issuer);
      return {
        async prepareLogin(handle: string, browserBinding: string, globalSessionToken?: string) {
          const { saved } = await continuation(handle, { browserBinding });
          if (saved.authentication.kind === "authenticated") {
            const { decision } = await inspectSession(saved, globalSessionToken);
            if (decision !== "login")
              throw new OidcProtocolError("invalid_request", "Login request has already been completed");
          }
          return bindSession(handle, browserBinding, saved);
        },
        async inspectLoginContinuation(
          handle: string,
          browser: { browserBinding: string; globalSessionToken?: string },
        ) {
          const { decision, saved, clientCode, clientName, expiresAt, existingSessionToken } =
            await inspectLoginContinuation(handle, browser);
          if (decision !== "login") return { decision } as const;
          return {
            decision,
            clientCode,
            clientName,
            expiresAt,
            existingSessionToken,
            complete: bindSession(handle, browser.browserBinding, saved),
          } as const;
        },
      };
    },
  };
}
