import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { createOidcAuthorizationContext } from "./continuation";
import { createOidcState, type OidcStateRedis } from "./state";

export { OidcProtocolError, OidcStateUnavailableError } from "./errors";

interface OidcContinuationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: OidcStateRedis;
  namespace: string;
}

/** Auth API inspects the browser continuation and attaches the exact QR root proof. */
export function createOidcWechatQrContinuation(options: OidcContinuationOptions) {
  const context = createOidcAuthorizationContext(options, createOidcState(options.redis, options.namespace));
  return {
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      const { inspectLoginContinuation, prepareWechatQrCompletion } = context.forOperation(operation, issuer);
      return { inspectLoginContinuation, prepareWechatQrCompletion };
    },
  };
}
