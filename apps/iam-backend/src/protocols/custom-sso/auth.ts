import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createLoginContinuation } from "../login-continuation";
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

export function createCustomSsoLoginContinuation(options: CustomSsoAuthOptions) {
  const state = createCustomSsoState(options.db);
  const { inspectLoginContinuation } = createCustomSsoAuthorizationContext(options, state);
  return createLoginContinuation(
    (continuation, browser) => inspectLoginContinuation({ continuation, ...browser }),
    state.bindSession,
    () => new BadRequestError("登录请求已失效，请返回应用重新发起登录"),
  );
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
