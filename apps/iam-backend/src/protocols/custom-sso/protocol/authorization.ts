import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import {
  type SessionKernel,
  SessionStorageError,
  type UserSessionObservation,
} from "@backend/identity/session-kernel/core";
import type { SubjectAccessOperation } from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { isValidPkceS256Challenge } from "@backend/platform/runtime/pkce";
import { isAuthenticationTooOld, needsContinuationReauthentication } from "@backend/platform/runtime/reauth";
import { LoginPageGuardDecision } from "@iam/contracts-auth";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import { z } from "zod";
import { opaqueAuthorizationCode } from "../../authorization-code";
import {
  CustomSsoAdmissionUnavailableError,
  CustomSsoStateUnavailableError,
  InvalidRedirectUriError,
} from "../authorization.error";
import type { createSsoRedirectUrlValidator } from "../redirect-url.validator";
import {
  type AcceptedAuthorization,
  createCustomSsoAuthorizationContext,
  type LoginContinuationInput,
  randomHandle,
} from "./continuation";
import type { CustomSsoProtocolStores } from "./ports";

interface AuthorizationInput {
  clientCode: string;
  redirectUrl: string;
  callbackUrl?: string;
  state?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  prompt?: string;
  maxAge?: string;
  globalSessionToken?: string;
  resumeHandle?: string;
  browserBinding?: string;
}

export interface CustomSsoAuthorizationCoreOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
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

function needsReauthentication({ prompt, maxAge }: AcceptedAuthorization, observation: UserSessionObservation) {
  return prompt === "login" || maxAge === 0 || (maxAge !== undefined && isAuthenticationTooOld(maxAge, observation));
}

function silentLoginRequired(accepted: AcceptedAuthorization, clearGlobalSessionCookie = false) {
  return {
    kind: "silent_login_required" as const,
    redirectUrl: accepted.redirectUrl,
    ...(accepted.state === undefined ? {} : { state: accepted.state }),
    clearGlobalSessionCookie,
  };
}

function sessionLost(accepted: AcceptedAuthorization) {
  if (accepted.prompt === "none") return silentLoginRequired(accepted);
  throw new AuthzUnauthorizedError("会话已失效");
}

function mapSessionStorageError(error: unknown): never {
  if (error instanceof SessionStorageError) throw new CustomSsoStateUnavailableError("unknown", { cause: error });
  throw error;
}

export function createCustomSsoAuthorizationCore(
  options: CustomSsoAuthorizationCoreOptions,
  state: CustomSsoProtocolStores["codes"],
) {
  const codeTtl = z.number().int().positive().parse(options.codeTtlSeconds);
  const continuationTtl = z.number().int().positive().parse(options.continuationTtlSeconds);
  const { forOperation } = createCustomSsoAuthorizationContext(options, state);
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
        const { codeChallenge, codeChallengeMethod, prompt, maxAge: rawMaxAge } = input;
        if (
          (codeChallenge !== undefined || codeChallengeMethod !== undefined) &&
          (codeChallengeMethod !== "S256" || !isValidPkceS256Challenge(codeChallenge ?? ""))
        ) {
          throw new BadRequestError("PKCE 参数无效");
        }
        if (prompt !== undefined && prompt !== "none" && prompt !== "login") {
          throw new BadRequestError("prompt 参数无效");
        }
        const maxAge = rawMaxAge === undefined ? undefined : Number(rawMaxAge);
        if (rawMaxAge !== undefined && (!/^(?:0|[1-9]\d*)$/u.test(rawMaxAge) || !Number.isSafeInteger(maxAge))) {
          throw new BadRequestError("max_age 参数无效");
        }
        const accepted: AcceptedAuthorization = {
          clientCode: input.clientCode,
          redirectUrl,
          callbackEndpoint: selectCallbackEndpoint(config.callbackEndpoints, redirectUrl, input.callbackUrl),
          ...(input.state === undefined ? {} : { state: input.state }),
          ...(codeChallenge === undefined ? {} : { codeChallenge, codeChallengeMethod: "S256" }),
          ...(prompt === undefined ? {} : { prompt }),
          ...(maxAge === undefined ? {} : { maxAge }),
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
            if (accepted.prompt === "none") {
              return {
                kind: "silent_denied" as const,
                clientCode: accepted.clientCode,
                redirectUrl: accepted.redirectUrl,
                ...(accepted.state === undefined ? {} : { state: accepted.state }),
              };
            }
            await consume(resume);
            return { kind: "denied" as const, clientCode: accepted.clientCode };
          }
          if (result !== "match") throw new CustomSsoAdmissionUnavailableError();
        }
        const opened = await sessions
          .openClientSession(observation, { clientId: accepted.clientCode, protocol: "custom_sso" })
          .catch(mapSessionStorageError);
        if (opened.status !== "created" && opened.status !== "reused") return sessionLost(accepted);
        const lifetime = await sessions.getIssuanceLifetime(opened.value, codeTtl).catch(mapSessionStorageError);
        if (lifetime.remainingSeconds <= 0) return sessionLost(accepted);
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
          issuedAt: lifetime.issuedAt,
          expiresAt: lifetime.expiresAt,
        });
        return {
          kind: "granted" as const,
          ...accepted,
          code: opaqueAuthorizationCode(codeId),
        };
      }
      return {
        inspectLoginContinuation,
        async checkLoginContinuation(input: LoginContinuationInput) {
          const {
            accepted,
            client: snapshot,
            reauthFrom,
          } = await continuation(input.continuation, input.browserBinding);
          const observation = await root(input.globalSessionToken);
          const reauth =
            observation !== null && needsContinuationReauthentication(accepted.maxAge, reauthFrom, observation);
          return {
            decision: observation && !reauth ? LoginPageGuardDecision.Continue : LoginPageGuardDecision.Login,
            ...(reauth ? { reauth: true } : {}),
            clientCode: accepted.clientCode,
            clientName: snapshot.clientName,
            clearGlobalSessionCookie: Boolean(input.globalSessionToken && !observation),
          };
        },
        async authorize(input: AuthorizationInput) {
          const { accepted, client } = await accept(input);
          const trustedDigest =
            input.resumeHandle === undefined
              ? null
              : await state.consumeTrustedResume({
                  handle: input.resumeHandle,
                  client: input.clientCode,
                  redirectUrl: input.redirectUrl,
                  state: input.state,
                });
          const observation = await root(trustedDigest ?? input.globalSessionToken);
          if (observation && !needsReauthentication(accepted, observation)) {
            return await completeAuthorization(accepted, observation, client);
          }
          const clearGlobalSessionCookie = Boolean(!trustedDigest && input.globalSessionToken && !observation);
          if (accepted.prompt === "none") {
            return silentLoginRequired(accepted, clearGlobalSessionCookie);
          }
          const reauthFrom = observation && {
            userSessionId: observation.userSession.userSessionId,
            authTime: observation.userSession.authTime,
          };
          const browserBinding = input.browserBinding || randomHandle();
          const handle = await state.saveContinuation(
            { ...accepted, ...(reauthFrom ? { reauthFrom } : {}) },
            browserBinding,
            continuationTtl,
          );
          return {
            kind: "login" as const,
            continuation: handle,
            browserBinding,
            continuationTtlSeconds: continuationTtl,
            clearGlobalSessionCookie,
          };
        },
        async resume(input: LoginContinuationInput) {
          const {
            accepted,
            client: snapshot,
            reauthFrom,
          } = await continuation(input.continuation, input.browserBinding);
          const observation = await root(input.globalSessionToken);
          if (!observation) {
            return {
              kind: "login_required" as const,
              clearGlobalSessionCookie: input.globalSessionToken !== undefined,
            };
          }
          if (needsContinuationReauthentication(accepted.maxAge, reauthFrom, observation)) {
            return { kind: "login_required" as const, clearGlobalSessionCookie: false };
          }
          return await completeAuthorization(accepted, observation, snapshot, input);
        },
      };
    },
  };
}

export type CustomSsoAuthorization = ReturnType<typeof createCustomSsoAuthorizationCore>;
