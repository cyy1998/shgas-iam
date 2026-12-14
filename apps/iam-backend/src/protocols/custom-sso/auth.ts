import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel } from "@backend/identity/session-kernel";
import { requireSubjectAccessOperation, type SubjectAccessOperation } from "@backend/identity/subject-access";
import { createCustomSsoAuthorizationContext } from "./protocol/continuation";
import { createCustomSsoState } from "./protocol/state";
import type { CustomSsoStateRedis } from "./protocol/state-redis";
import { authenticateCustomSsoToken } from "./protocol/token-authentication";
import { createCustomSsoTokenState } from "./protocol/token-state";

export { InvalidSsoClientError } from "./authorization.error";
export { shouldPreserveCustomSsoSessionCookie } from "./protocol-validation.error";

interface CustomSsoAuthOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: CustomSsoStateRedis;
  namespace: string;
}

export function createCustomSsoWechatQrContinuation(options: CustomSsoAuthOptions) {
  const context = createCustomSsoAuthorizationContext(options, createCustomSsoState(options.redis, options.namespace));
  return {
    forOperation(operation: SubjectAccessOperation) {
      return { inspectLoginContinuation: context.forOperation(operation).inspectLoginContinuation };
    },
  };
}

export function createCustomSsoPublicTokenAuthenticator({ kernel, clients, redis, namespace }: CustomSsoAuthOptions) {
  const tokens = createCustomSsoTokenState(redis, namespace);
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = kernel.forOperation(operation);
      return {
        async authenticatePublicToken(bearer: string, clientCode: string) {
          const { access } = await authenticateCustomSsoToken({
            tokens,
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
