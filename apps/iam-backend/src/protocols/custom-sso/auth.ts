import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel/core";
import { requireSubjectAccessOperation, type SubjectAccessOperation } from "@backend/identity/subject-access/core";
import { createCustomSsoAuthorizationContext } from "./protocol/continuation";
import { createCustomSsoState } from "./protocol/state";
import { authenticateCustomSsoToken } from "./protocol/token-authentication";

export { InvalidSsoClientError } from "./authorization.error";
export { createTrustedSsoResumeStore } from "./protocol/state";
export { shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";

interface CustomSsoAuthOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  db: import("@backend/identity/session-kernel/postgres").SessionDb;
}

export function createCustomSsoWechatQrContinuation(options: CustomSsoAuthOptions) {
  const context = createCustomSsoAuthorizationContext(options, createCustomSsoState(options.db));
  return {
    forOperation(operation: SubjectAccessOperation) {
      return { inspectLoginContinuation: context.forOperation(operation).inspectLoginContinuation };
    },
  };
}

export function createCustomSsoPublicTokenAuthenticator({ kernel, clients }: Omit<CustomSsoAuthOptions, "db">) {
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = kernel.forOperation(operation);
      return {
        async authenticatePublicToken(bearer: string, clientCode: string) {
          const { access } = await authenticateCustomSsoToken({
            sessions,
            operation,
            clients,
            bearer,
            clientCode,
          });
          return {
            subjectIdentifier: access.observation.userSession.subjectIdentifier,
            authenticatedClientCode: clientCode,
          };
        },
      };
    },
  };
}
