import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { createOidcAuthorizationContext } from "./continuation";
import { createOidcState } from "./state";

export { OidcProtocolError, OidcStateUnavailableError } from "./errors";

interface OidcContinuationOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  db: import("@backend/identity/session-kernel/postgres").SessionDb;
}

/** Auth API inspects the browser continuation and attaches the exact QR root proof. */
export function createOidcWechatQrContinuation(options: OidcContinuationOptions) {
  const context = createOidcAuthorizationContext(options, createOidcState(options.db));
  return {
    forIssuer(issuer: string) {
      const { inspectLoginContinuation, prepareWechatQrCompletion } = context.forIssuer(issuer);
      return { inspectLoginContinuation, prepareWechatQrCompletion };
    },
  };
}
