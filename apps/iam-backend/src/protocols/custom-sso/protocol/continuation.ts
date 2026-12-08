import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel, UserSessionObservation } from "@backend/identity/session-kernel";
import {
  requireSubjectAccessOperation,
  resolveOptionalPermittedRootSession,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { type AcceptedAuthorization, createCustomSsoState, type ReauthFrom } from "./state";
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

export function isAuthenticationTooOld(maxAge: number, { observedAt, userSession }: UserSessionObservation) {
  return observedAt - userSession.authTime > maxAge * 1000;
}

function isReauthSatisfied(reauthFrom: ReauthFrom, { userSession }: UserSessionObservation) {
  return (
    userSession.userSessionId !== reauthFrom.userSessionId ||
    userSession.instance !== reauthFrom.instance ||
    userSession.authTime > reauthFrom.authTime
  );
}

export function needsContinuationReauthentication(
  { maxAge }: AcceptedAuthorization,
  reauthFrom: ReauthFrom | undefined,
  observation: UserSessionObservation,
) {
  return (
    (reauthFrom !== undefined && !isReauthSatisfied(reauthFrom, observation)) ||
    (maxAge !== undefined && maxAge > 0 && isAuthenticationTooOld(maxAge, observation))
  );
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
        const { expiresAt, reauthFrom, ...accepted } = saved;
        const snapshot = await client(accepted.clientCode);
        if (
          !snapshot.ssoConfig.callbackEndpoints.some((endpoint) => new URL(endpoint).href === accepted.callbackEndpoint)
        ) {
          throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        }
        return { accepted, client: snapshot, expiresAt, reauthFrom };
      }
      async function root(token?: string, failOnIdentityMismatch = false) {
        const outcome = await resolveOptionalPermittedRootSession(sessions, operation, token);
        switch (outcome.status) {
          case "resolved":
            return outcome.observation;
          case "absent":
          case "disabled":
          case "unauthorized":
            return null;
          case "corrupt":
          case "storage_error":
            throw new SubjectAccessUnavailableError();
          case "denied":
            if (failOnIdentityMismatch && outcome.error.reason === "identity_mismatch") {
              throw new SubjectAccessUnavailableError(outcome.error);
            }
            return null;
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
            reauthFrom,
          } = await continuation(input.continuation, input.browserBinding);
          const parent = await root(input.globalSessionToken, true);
          const reauth = parent !== null && needsContinuationReauthentication(accepted, reauthFrom, parent);
          return {
            clientCode: accepted.clientCode,
            clientName: snapshot.clientName,
            expiresAt,
            root: reauth ? null : parent,
            ...(reauth ? { existingSessionToken: input.globalSessionToken } : {}),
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
