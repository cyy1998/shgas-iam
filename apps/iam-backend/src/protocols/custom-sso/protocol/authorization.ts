import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import {
  type AuthenticatedRoot,
  type SessionKernel,
  type SessionScope,
  SessionStorageError,
} from "@backend/identity/session-kernel/core";
import { AuthzUnauthorizedError, BadRequestError } from "@backend/platform/runtime/errors";
import { isValidPkceS256Challenge } from "@backend/platform/runtime/pkce";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import { z } from "zod";
import {
  authenticationDeadline,
  authenticationDecision,
  initialAuthentication,
  isAuthenticationTooOld,
  type LoginResume,
} from "../../authentication-continuation";
import { opaqueAuthorizationCode } from "../../authorization-code";
import {
  CustomSsoAdmissionUnavailableError,
  CustomSsoStateUnavailableError,
  InvalidRedirectUriError,
} from "../authorization.error";
import type { createSsoRedirectUrlValidator } from "../redirect-url.validator";
import {
  type AcceptedAuthorization,
  type CustomSsoContinuation,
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
  kernel: SessionKernel;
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

type Resume = LoginResume<CustomSsoContinuation>;

function restart(): never {
  throw new BadRequestError("登录请求已失效，请返回应用重新发起登录");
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
  const { client, continuation, root, inspectLoginContinuation } = createCustomSsoAuthorizationContext(options, state);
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
  async function consume(input?: Resume) {
    if (input && !(await state.consumeContinuation(input.handle, input.browserBinding, input.saved))) {
      restart();
    }
  }
  async function completeAuthorization(
    sessions: SessionScope,
    accepted: AcceptedAuthorization,
    observation: AuthenticatedRoot,
    policy: Pick<ClientSnapshotValue, "admissionEnabled" | "admissionFilter">,
    resume?: Resume,
  ) {
    if (policy.admissionEnabled) {
      const result = await options.admission.evaluate({
        clientCode: accepted.clientCode,
        subjectIdentifier: observation.subject.subjectIdentifier,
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
    if (isAuthenticationTooOld(accepted.maxAge, opened.value)) return null;
    const lifetime = await sessions.getIssuanceLifetime(opened.value, codeTtl).catch(mapSessionStorageError);
    if (lifetime.remainingSeconds <= 0) return sessionLost(accepted);
    const { userSession, clientSession } = opened.value;
    const codeId = randomHandle();
    const issue = await state.saveCode(
      {
        ...accepted,
        version: 1,
        protocol: "custom_sso",
        codeId,
        userSessionId: userSession.userSessionId,
        clientSessionId: clientSession.clientSessionId,
        issuedAt: lifetime.issuedAt,
        expiresAt: lifetime.expiresAt,
      },
      resume,
    );
    if (issue === "login_required") return null;
    if (issue === "invalid") restart();
    return {
      kind: "granted" as const,
      ...accepted,
      code: opaqueAuthorizationCode(codeId),
    };
  }
  return {
    async checkLoginContinuation(input: LoginContinuationInput) {
      const { decision, clientCode, clientName, existingSessionToken, clearGlobalSessionCookie } =
        await inspectLoginContinuation(input);
      if (decision === "restart") restart();
      return {
        decision,
        clientCode,
        clientName,
        clearGlobalSessionCookie,
        ...(existingSessionToken ? { reauth: true } : {}),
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
      return options.kernel.run(async (sessions) => {
        const observation = await root(sessions, trustedDigest ?? input.globalSessionToken);
        const pending = { authorization: accepted, authentication: initialAuthentication(accepted) };
        if (observation && authenticationDecision(pending, observation) === "continue") {
          const result = await completeAuthorization(sessions, accepted, observation, client);
          if (result) return result;
        }
        const clearGlobalSessionCookie = Boolean(!trustedDigest && input.globalSessionToken && !observation);
        if (accepted.prompt === "none") {
          return silentLoginRequired(accepted, clearGlobalSessionCookie);
        }
        const browserBinding = input.browserBinding || randomHandle();
        const handle = await state.saveContinuation(pending, browserBinding, continuationTtl);
        return {
          kind: "login" as const,
          continuation: handle,
          browserBinding,
          continuationTtlSeconds: continuationTtl,
          clearGlobalSessionCookie,
        };
      });
    },
    async resume(input: LoginContinuationInput) {
      const { saved, client: snapshot } = await continuation(input.continuation, input.browserBinding);
      return options.kernel.run(async (sessions) => {
        const observation = await root(sessions, input.globalSessionToken);
        const decision = authenticationDecision(saved, observation);
        if (decision === "restart") restart();
        if (observation && decision === "continue") {
          const result = await completeAuthorization(sessions, saved.authorization, observation, snapshot, {
            handle: input.continuation,
            browserBinding: input.browserBinding ?? "",
            authenticatedUntil: authenticationDeadline(saved.authorization.maxAge, observation),
            saved,
          });
          if (result) return result;
        }
        return {
          kind: "login_required" as const,
          clearGlobalSessionCookie: !observation && input.globalSessionToken !== undefined,
        };
      });
    },
  };
}

export type CustomSsoAuthorization = ReturnType<typeof createCustomSsoAuthorizationCore>;
