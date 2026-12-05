import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { type SessionKernel, SessionStorageError } from "@backend/identity/session-kernel";
import {
  requireSubjectAccessOperation,
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  SubjectAccessOperationDeniedError,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { createCustomSsoState } from "./state";
import type { CustomSsoStateRedis } from "./state-redis";

interface CustomSsoContinuationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: CustomSsoStateRedis;
  namespace: string;
}

export interface LoginContinuationInput {
  continuation: string;
  globalSessionToken?: string;
  browserBinding?: string;
}

export function createCustomSsoAuthorizationContext(options: CustomSsoContinuationOptions) {
  const state = createCustomSsoState(options.redis, options.namespace);
  return {
    state,
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      function client(clientCode: string) {
        return acquireCustomSsoClient(options.clients, clientCode);
      }
      async function continuation(handle: string, browserBinding?: string) {
        const saved = await state.readContinuation(handle, browserBinding ?? "");
        if (!saved) throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        const { expiresAt, ...accepted } = saved;
        const snapshot = await client(accepted.clientCode);
        if (accepted.redeemer !== snapshot.ssoConfig.callbackType) {
          throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        }
        return { accepted, client: snapshot, expiresAt };
      }
      async function root(token?: string, failOnIdentityMismatch = false) {
        if (!token) return null;
        try {
          const result = await sessions.resolveUserSession(token);
          if (result.status === "corrupt") throw new SubjectAccessUnavailableError();
          if (result.status !== "resolved") return null;
          const user = result.value.userSession;
          await operation.acquireForSession({
            principalSessionId: user.userSessionId,
            subjectIdentifier: user.subjectIdentifier,
            subjectContext: user.subjectContext,
          });
          return result.value;
        } catch (error) {
          if (
            failOnIdentityMismatch &&
            error instanceof SubjectAccessOperationDeniedError &&
            error.reason === "identity_mismatch"
          ) {
            throw new SubjectAccessUnavailableError(error);
          }
          if (error instanceof SubjectAccessDisabledError || error instanceof AuthzUnauthorizedError) return null;
          if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
          throw error;
        }
      }
      return {
        client,
        continuation,
        root,
        async inspectLoginContinuation(input: LoginContinuationInput) {
          const {
            accepted,
            client: snapshot,
            expiresAt,
          } = await continuation(input.continuation, input.browserBinding);
          return {
            clientCode: accepted.clientCode,
            clientName: snapshot.clientName,
            expiresAt,
            root: await root(input.globalSessionToken, true),
          };
        },
      };
    },
  };
}

export function createCustomSsoWechatQrContinuation(options: CustomSsoContinuationOptions) {
  const context = createCustomSsoAuthorizationContext(options);
  return {
    forOperation(operation: SubjectAccessOperation) {
      return { inspectLoginContinuation: context.forOperation(operation).inspectLoginContinuation };
    },
  };
}
