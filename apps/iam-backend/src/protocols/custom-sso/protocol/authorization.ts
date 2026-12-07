import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import { type SessionKernel, SessionStorageError, type UserSessionObservation } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { LoginPageGuardDecision } from "@iam/contracts-auth";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import { z } from "zod";
import { CustomSsoAdmissionUnavailableError, InvalidRedirectUriError } from "../authorization.error";
import type { createSsoRedirectUrlValidator } from "../redirect-url.validator";
import { createCustomSsoAuthorizationContext, type LoginContinuationInput } from "./continuation";
import type { AcceptedAuthorization } from "./state";
import { randomHandle } from "./state";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError } from "./state-redis";

interface AuthorizationInput {
  clientCode: string;
  redirectUrl: string;
  callbackUrl?: string;
  state?: string;
  globalSessionToken?: string;
  browserBinding?: string;
}

export interface CustomSsoAuthorizationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: CustomSsoStateRedis;
  namespace: string;
  codeTtlSeconds: number;
  continuationTtlSeconds: number;
  redirectUrls: ReturnType<typeof createSsoRedirectUrlValidator>;
  admission: {
    evaluate(input: ApplicationAdmissionInput): Promise<ApplicationAdmissionResult>;
  };
}

function selectCallbackEndpoint(
  callbackEndpoints: readonly string[],
  redirectUrl: string,
  requestedCallbackUrl?: string,
): string {
  const normalizedCallbacks = callbackEndpoints.map((endpoint) => new URL(endpoint).href);
  if (requestedCallbackUrl !== undefined) {
    let requested: string;
    try {
      requested = new URL(requestedCallbackUrl).href;
    } catch {
      throw new InvalidRedirectUriError("非法回调地址");
    }
    if (!normalizedCallbacks.includes(requested)) throw new InvalidRedirectUriError("非法回调地址");
    return requested;
  }
  const [onlyCallback] = normalizedCallbacks;
  if (onlyCallback !== undefined && normalizedCallbacks.length === 1) return onlyCallback;

  const origin = new URL(redirectUrl).origin;
  const matches = normalizedCallbacks.filter((endpoint) => new URL(endpoint).origin === origin);
  const [match] = matches;
  if (match !== undefined && matches.length === 1) return match;
  throw new InvalidRedirectUriError("无法唯一确定回调地址");
}

export function createCustomSsoAuthorization(options: CustomSsoAuthorizationOptions) {
  const codeTtl = z.number().int().positive().parse(options.codeTtlSeconds);
  const continuationTtl = z.number().int().positive().parse(options.continuationTtlSeconds);
  const { state, forOperation } = createCustomSsoAuthorizationContext(options);
  return {
    forOperation(operation: SubjectAccessOperation) {
      const { client, continuation, root, inspectLoginContinuation } = forOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      async function accept(input: AuthorizationInput) {
        const snapshot = await client(input.clientCode);
        const config = snapshot.ssoConfig;
        const redirectUrl = options.redirectUrls.normalizeAllowed(
          input.clientCode,
          input.redirectUrl,
          config.validRedirectUrls,
        );
        if (redirectUrl === null) throw new InvalidRedirectUriError("非法重定向地址");
        const accepted: AcceptedAuthorization = {
          clientCode: input.clientCode,
          redirectUrl,
          callbackEndpoint: selectCallbackEndpoint(config.callbackEndpoints, redirectUrl, input.callbackUrl),
          ...(input.state === undefined ? {} : { state: input.state }),
        };
        return { accepted, client: snapshot };
      }
      async function consume(input?: LoginContinuationInput) {
        if (input && !(await state.consumeContinuation(input.continuation, input.browserBinding ?? ""))) {
          throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
        }
      }
      async function completeAuthorization(
        accepted: AcceptedAuthorization,
        observation: UserSessionObservation,
        policy: Pick<ClientSnapshotValue, "admissionEnabled" | "admissionFilter">,
        resume?: LoginContinuationInput,
      ) {
        if (policy.admissionEnabled) {
          const result = await options.admission.evaluate({
            clientCode: accepted.clientCode,
            subjectIdentifier: observation.userSession.subjectIdentifier,
            filter: policy.admissionFilter,
          });
          if (result === "no-match") {
            await consume(resume);
            return { kind: "denied" as const, clientCode: accepted.clientCode };
          }
          if (result !== "match") throw new CustomSsoAdmissionUnavailableError();
        }
        const opened = await sessions.openClientSession(observation, {
          clientId: accepted.clientCode,
          protocol: "custom_sso",
        });
        if (opened.status !== "created" && opened.status !== "reused") throw new AuthzUnauthorizedError("会话已失效");
        const lifetime = await sessions.getIssuanceLifetime(opened.value, codeTtl);
        if (lifetime.remainingSeconds <= 0) throw new AuthzUnauthorizedError("会话已失效");
        const { userSession, clientSession } = sessions.useObservation(opened.value);
        if (!clientSession) throw new AuthzUnauthorizedError();
        await consume(resume);
        const codeId = randomHandle();
        await state.saveCode({
          ...accepted,
          version: 1,
          protocol: "custom_sso",
          codeId,
          userSessionId: userSession.userSessionId,
          clientSessionId: clientSession.clientSessionId,
          userSessionInstance: userSession.instance,
          clientSessionInstance: clientSession.instance,
          issuedAt: lifetime.issuedAt,
          expiresAt: lifetime.expiresAt,
        });
        return {
          kind: "granted" as const,
          ...accepted,
          code: `${codeId}.${userSession.userSessionId}.${clientSession.clientSessionId}`,
        };
      }
      return {
        inspectLoginContinuation,
        async checkLoginContinuation(input: LoginContinuationInput) {
          const { accepted, client: snapshot } = await continuation(input.continuation, input.browserBinding);
          const observation = await root(input.globalSessionToken);
          return {
            decision: observation ? LoginPageGuardDecision.Continue : LoginPageGuardDecision.Login,
            clientCode: accepted.clientCode,
            clientName: snapshot.clientName,
            clearGlobalSessionCookie: Boolean(input.globalSessionToken && !observation),
          };
        },
        async authorize(input: AuthorizationInput) {
          const { accepted, client } = await accept(input);
          const observation = await root(input.globalSessionToken);
          if (observation) return await completeAuthorization(accepted, observation, client);
          const browserBinding = input.browserBinding || randomHandle();
          const handle = await state.saveContinuation(accepted, browserBinding, continuationTtl);
          return {
            kind: "login" as const,
            continuation: handle,
            browserBinding,
            continuationTtlSeconds: continuationTtl,
            clearGlobalSessionCookie: Boolean(input.globalSessionToken),
          };
        },
        async resume(input: LoginContinuationInput) {
          const { accepted, client: snapshot } = await continuation(input.continuation, input.browserBinding);
          const observation = await root(input.globalSessionToken);
          if (!observation) {
            return {
              kind: "login_required" as const,
              clearGlobalSessionCookie: input.globalSessionToken !== undefined,
            };
          }
          try {
            return await completeAuthorization(accepted, observation, snapshot, input);
          } catch (error) {
            if (error instanceof SessionStorageError) throw new CustomSsoStateUnavailableError();
            throw error;
          }
        },
      };
    },
  };
}

export type CustomSsoAuthorization = ReturnType<typeof createCustomSsoAuthorization>;
