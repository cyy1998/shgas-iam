import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { createCustomSsoAuthorizationContext } from "./protocol/continuation";
import { createCustomSsoState } from "./protocol/state";
import { authenticateCustomSsoToken } from "./protocol/token-authentication";

export { InvalidSsoClientError } from "./authorization.error";
export { createTrustedSsoResumeStore } from "./protocol/state";
export { shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";

interface CustomSsoAuthOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  db: import("@backend/identity/session-kernel/postgres").SessionDb;
}

export function createCustomSsoWechatQrContinuation(options: CustomSsoAuthOptions) {
  const { inspectLoginContinuation } = createCustomSsoAuthorizationContext(options, createCustomSsoState(options.db));
  return { inspectLoginContinuation };
}

export function createCustomSsoPublicTokenAuthenticator({ kernel, clients }: Omit<CustomSsoAuthOptions, "db">) {
  return {
    authenticatePublicToken(bearer: string, clientCode: string) {
      return kernel.run(async (sessions) => {
        const { observation } = await authenticateCustomSsoToken({ sessions, clients, bearer, clientCode });
        return {
          subjectIdentifier: observation.subject.subjectIdentifier,
          authenticatedClientCode: clientCode,
        };
      });
    },
  };
}
