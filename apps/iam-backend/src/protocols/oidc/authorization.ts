import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import type {
  AuthenticatedRoot,
  SessionKernel,
  SessionScope,
  UserSessionObservation,
} from "@backend/identity/session-kernel/core";
import { isValidPkceS256Challenge } from "@backend/platform/runtime/pkce";
import { isAuthenticationTooOld, needsContinuationReauthentication } from "@backend/platform/runtime/reauth";
import { buildApplicationAccessDeniedPath } from "@iam/contracts-auth";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import {
  ClientCodeSchema,
  getClientSsoTokenEndpointAuthMethods,
  isClientSsoPkceRequired,
  matchesRegisteredOidcRedirectUri,
  OIDC_FIXED_PROTOCOL_CAPABILITIES,
  OIDC_SUPPORTED_SCOPES,
} from "@iam/contracts-core";
import { z } from "zod";
import { opaqueAuthorizationCode } from "../authorization-code";
import { createOidcAuthorizationContext, type OidcBrowserInput } from "./continuation";
import { OidcProtocolError } from "./errors";
import type { OidcProtocolStores } from "./ports";
import type { OidcHintVerificationPort } from "./signing";
import type { OidcAuthorizationResponse } from "./wire";
import {
  type AcceptedAuthorization,
  digest,
  OidcResponseModeSchema,
  parseCompletionDigest,
  randomHandle,
} from "./wire";

export type { OidcBrowserInput } from "./continuation";

export interface OidcAuthorizationCoreOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
  codeTtlSeconds: number;
  continuationTtlSeconds: number;
  hintVerification?: OidcHintVerificationPort;
  admission: {
    evaluate(input: ApplicationAdmissionInput): Promise<ApplicationAdmissionResult>;
  };
}
export type OidcAuthorizationResult =
  | { kind: "response"; response: OidcAuthorizationResponse; clearGlobalSessionCookie?: boolean }
  | { kind: "denied"; clientCode: string; response: OidcAuthorizationResponse }
  | { kind: "login"; handle: string; browserBinding: string; ttl: number; clearGlobalSessionCookie: boolean };

type AdmissionPolicy = Pick<ClientSnapshotValue, "admissionEnabled" | "admissionFilter">;

function invalid(description: string): never {
  throw new OidcProtocolError("invalid_request", description);
}

function isNonBlankProtocolValue(value: string): boolean {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Reject ASCII control characters from the request.
  return value.trim().length > 0 && !/[\x00-\x1F\x7F]/u.test(value);
}

function callbackParameters(issuer: string, state: string | undefined) {
  return { iss: issuer, ...(state === undefined ? {} : { state }) };
}

function hasFirstLoginProof(
  completionDigest: string | null,
  completion: string | undefined,
  root: UserSessionObservation,
) {
  const { root: exactRoot, guard } = parseCompletionDigest(completionDigest);
  if (!exactRoot) return Boolean(completion && guard === digest(completion));
  if (exactRoot === digest(root.userSession.userSessionId)) return true;
  const amr = root.userSession.amr;
  return Boolean(
    completion && guard === digest(completion) && amr.length === 1 && (amr[0] === "pwd" || amr[0] === "sms"),
  );
}

export function createOidcAuthorizationCore(options: OidcAuthorizationCoreOptions, state: OidcProtocolStores["codes"]) {
  const codeTtl = z.number().int().positive().parse(options.codeTtlSeconds);
  const continuationTtl = z.number().int().positive().parse(options.continuationTtlSeconds);
  const context = createOidcAuthorizationContext(options, state);
  return {
    forIssuer(issuer: string) {
      const { client, root, continuation, inspectLoginContinuation, prepareWechatQrCompletion } =
        context.forIssuer(issuer);
      async function accept(parameters: URLSearchParams) {
        // Only known parameters participate. Disabled claims/resource and arbitrary extensions stay ignored.
        const known = [
          "response_type",
          "response_mode",
          "scope",
          "state",
          "nonce",
          "code_challenge",
          "code_challenge_method",
          "prompt",
          "ui_locales",
          "max_age",
          "id_token_hint",
          "request",
          "request_uri",
          "registration",
        ];
        const isDuplicate = (key: string) => parameters.getAll(key).length > 1;
        for (const key of ["client_id", "redirect_uri"]) {
          if (isDuplicate(key)) invalid(`Duplicate parameter: ${key}`);
        }
        const clientId = parameters.get("client_id");
        if (!clientId || !ClientCodeSchema.safeParse(clientId).success) invalid("client_id is required");
        const observedClient = await client(clientId);
        const config = observedClient.ssoConfig;
        const redirectUri = parameters.get("redirect_uri") ?? "";
        if (!redirectUri || !matchesRegisteredOidcRedirectUri(config, redirectUri))
          invalid("redirect_uri must match a registered URI");
        const responseMode = OidcResponseModeSchema.safeParse(
          isDuplicate("response_mode") ? "query" : (parameters.get("response_mode") ?? "query"),
        );
        const rawState = parameters.get("state");
        const stateValue =
          rawState !== null && !isDuplicate("state") && isNonBlankProtocolValue(rawState) ? rawState : undefined;
        function reject(error: string, description: string): never {
          throw new OidcProtocolError(error, description, 400, {
            redirectUri,
            responseMode: responseMode.success ? responseMode.data : "query",
            parameters: {
              ...callbackParameters(issuer, stateValue),
              error,
              error_description: description,
            },
          });
        }
        for (const key of known) {
          if (isDuplicate(key)) reject("invalid_request", `Duplicate parameter: ${key}`);
        }
        if (rawState !== null && stateValue === undefined)
          reject("invalid_request", "state must be non-blank and contain no control characters");
        if (!responseMode.success) reject("unsupported_response_mode", "Unsupported response_mode");
        for (const key of ["request", "request_uri", "registration"]) {
          if (parameters.has(key)) reject(`${key}_not_supported`, `${key} is not supported`);
        }
        const responseType = parameters.get("response_type");
        if (!responseType) reject("invalid_request", "response_type is required");
        if (responseType !== "code") reject("unsupported_response_type", "Only response_type=code is supported");
        const requestedScopes = [...new Set((parameters.get("scope") ?? "").split(" ").filter(Boolean))];
        if (!requestedScopes.includes("openid")) reject("invalid_scope", "Requested scope must include openid");
        const allowedScopes = new Set<string>(config.allowedScopes);
        const scopes = requestedScopes.filter((scope) => allowedScopes.has(scope));
        if (!scopes.includes("openid")) reject("invalid_scope", "Requested scope is not allowed");
        const challenge = parameters.get("code_challenge");
        const challengeMethod = parameters.get("code_challenge_method");
        const usePkce = isClientSsoPkceRequired(config) || challenge !== null || challengeMethod !== null;
        if (usePkce && (challenge === null || challengeMethod !== "S256" || !isValidPkceS256Challenge(challenge))) {
          reject("invalid_request", "S256 PKCE is required");
        }
        const rawPrompts = (parameters.get("prompt") ?? "").split(" ").filter(Boolean);
        if (rawPrompts.includes("none") && rawPrompts.length > 1) {
          reject("invalid_request", "Unsupported prompt combination");
        }
        const prompts = [...new Set(rawPrompts)].filter(
          (prompt) => prompt === "none" || prompt === "login" || prompt === "consent" || prompt === "select_account",
        );
        if (prompts.includes("consent")) reject("consent_required", "Interactive consent is not supported");
        if (prompts.includes("select_account"))
          reject("account_selection_required", "Account selection is not supported");
        const rawMaxAge = parameters.get("max_age");
        const maxAge = rawMaxAge === null ? undefined : Number(rawMaxAge);
        if (rawMaxAge !== null && (!/^(?:0|[1-9]\d*)$/u.test(rawMaxAge) || !Number.isSafeInteger(maxAge)))
          reject("invalid_request", "max_age must be a non-negative integer");
        const nonce = parameters.get("nonce");
        if (nonce !== null && !isNonBlankProtocolValue(nonce))
          reject("invalid_request", "nonce must be non-blank and contain no control characters");
        const rawHint = parameters.get("id_token_hint");
        let hintedSubject: string | undefined;
        if (rawHint !== null) {
          if (!rawHint || !options.hintVerification) reject("invalid_request", "Invalid id_token_hint");
          try {
            const hint = await options.hintVerification.verifyLogoutHint(rawHint, issuer);
            hintedSubject = hint.subjectIdentifier;
          } catch {
            reject("invalid_request", "Invalid id_token_hint");
          }
        }
        const accepted: AcceptedAuthorization = {
          issuer,
          clientId,
          redirectUri,
          scope: scopes.join(" "),
          ...(stateValue === undefined ? {} : { state: stateValue }),
          responseMode: responseMode.data,
          ...(challenge === null ? {} : { codeChallenge: challenge, codeChallengeMethod: "S256" }),
          prompt: prompts.join(" "),
          ...(nonce === null ? {} : { nonce }),
          ...(maxAge === undefined ? {} : { maxAge }),
        };
        return { accepted, observedClient, hintedSubject };
      }
      function needsReauthentication(accepted: AcceptedAuthorization, observed: UserSessionObservation) {
        return (
          accepted.prompt.split(" ").includes("login") ||
          accepted.maxAge === 0 ||
          (accepted.maxAge !== undefined && isAuthenticationTooOld(accepted.maxAge, observed))
        );
      }
      function loginRequired(
        accepted: AcceptedAuthorization,
        clearGlobalSessionCookie = false,
      ): OidcAuthorizationResult {
        return {
          kind: "response",
          clearGlobalSessionCookie,
          response: {
            redirectUri: accepted.redirectUri,
            responseMode: accepted.responseMode,
            parameters: {
              ...callbackParameters(accepted.issuer, accepted.state),
              error: "login_required",
              error_description: "Fresh authentication is required",
            },
          },
        };
      }
      async function checkAdmission(
        accepted: AcceptedAuthorization,
        parent: AuthenticatedRoot,
        policy: AdmissionPolicy,
      ): Promise<OidcAuthorizationResult | undefined> {
        if (!policy.admissionEnabled) return;
        const outcome = await options.admission.evaluate({
          clientCode: accepted.clientId,
          subjectIdentifier: parent.subject.subjectIdentifier,
          filter: policy.admissionFilter,
        });
        if (outcome === "match") return;
        const response = {
          redirectUri: accepted.redirectUri,
          responseMode: accepted.responseMode,
        };
        const context = callbackParameters(accepted.issuer, accepted.state);
        if (outcome === "no-match") {
          return {
            kind: "denied",
            clientCode: accepted.clientId,
            response: {
              ...response,
              parameters: {
                ...context,
                error: "access_denied",
                error_description: "Application access denied",
                ...(accepted.prompt === "none"
                  ? {}
                  : { error_uri: new URL(buildApplicationAccessDeniedPath(accepted.clientId), accepted.issuer).href }),
              },
            },
          };
        }
        const error = "temporarily_unavailable";
        const description = "Application admission unavailable";
        throw new OidcProtocolError(error, description, 503, {
          ...response,
          parameters: { ...context, error, error_description: description },
        });
      }
      async function consume(resume?: { handle: string; browserBinding: string }) {
        if (resume && !(await state.consumeContinuation(resume.handle, resume.browserBinding)))
          invalid("Login request has already been used");
      }
      async function completeAuthorization(
        sessions: SessionScope,
        accepted: AcceptedAuthorization,
        parent: AuthenticatedRoot,
        policy: AdmissionPolicy,
        resume?: { handle: string; browserBinding: string },
      ): Promise<OidcAuthorizationResult> {
        const denied = await checkAdmission(accepted, parent, policy);
        if (denied) {
          await consume(resume);
          return denied;
        }

        const opened = await sessions.openClientSession(parent, {
          clientId: accepted.clientId,
          protocol: "oidc",
        });
        if (
          opened.status === "missing" ||
          (accepted.maxAge !== undefined &&
            accepted.maxAge > 0 &&
            isAuthenticationTooOld(accepted.maxAge, opened.value))
        )
          return loginRequired(accepted);
        const lifetime = await sessions.getIssuanceLifetime(opened.value, codeTtl);
        if (lifetime.remainingSeconds <= 0) return loginRequired(accepted);
        await consume(resume);
        const { userSession, clientSession } = opened.value;
        const codeId = randomHandle();
        await state.saveCode({
          ...accepted,
          version: 1,
          protocol: "oidc",
          codeId,
          userSessionId: userSession.userSessionId,
          clientSessionId: clientSession.clientSessionId,
          issuedAt: lifetime.issuedAt,
          expiresAt: lifetime.expiresAt,
        });
        return {
          kind: "response",
          response: {
            redirectUri: accepted.redirectUri,
            responseMode: accepted.responseMode,
            parameters: {
              ...callbackParameters(accepted.issuer, accepted.state),
              code: opaqueAuthorizationCode(codeId),
            },
          },
        };
      }
      return {
        async authorize(parameters: URLSearchParams, browser: OidcBrowserInput): Promise<OidcAuthorizationResult> {
          const { accepted, observedClient, hintedSubject } = await accept(parameters);
          return options.kernel.run(async (sessions): Promise<OidcAuthorizationResult> => {
            const parent = await root(sessions, browser.globalSessionToken);
            if (
              parent &&
              !needsReauthentication(accepted, parent) &&
              (hintedSubject === undefined || hintedSubject === parent.subject.subjectIdentifier)
            ) {
              return await completeAuthorization(sessions, accepted, parent, observedClient);
            }
            const clearGlobalSessionCookie = !parent && Boolean(browser.globalSessionToken);
            if (accepted.prompt === "none") return loginRequired(accepted, clearGlobalSessionCookie);
            const reauthFrom = parent && {
              userSessionId: parent.userSession.userSessionId,
              authTime: parent.userSession.authTime,
            };
            const browserBinding = browser.browserBinding || randomHandle();
            const uiLocales = parameters.get("ui_locales");
            const handle = await state.saveContinuation(
              {
                authorization: accepted,
                completionDigest: null,
                ...(uiLocales ? { uiLocales } : {}),
                ...(reauthFrom ? { reauthFrom } : {}),
              },
              browserBinding,
              continuationTtl,
            );
            return {
              kind: "login",
              handle,
              browserBinding,
              ttl: continuationTtl,
              clearGlobalSessionCookie,
            };
          });
        },
        inspectLoginContinuation,
        async checkLoginContinuation(handle: string, browser: OidcBrowserInput) {
          const { saved, observedClient } = await continuation(handle, browser);
          const { clientId: clientCode } = saved.authorization;
          const { clientName } = observedClient;
          const parent = await options.kernel.run((sessions) => root(sessions, browser.globalSessionToken));
          const reauth =
            parent !== null && needsContinuationReauthentication(saved.authorization.maxAge, saved.reauthFrom, parent);
          if (parent && !reauth) {
            return { decision: "continue" as const, clientCode, clientName, clearGlobalSessionCookie: false };
          }
          const completion = randomHandle();
          if (
            !(await state.updateCompletion(handle, browser.browserBinding ?? "", issuer, {
              kind: "guard",
              digest: digest(completion),
            }))
          )
            invalid("Login request is invalid or expired");
          return {
            decision: "login" as const,
            clientCode,
            clientName,
            clearGlobalSessionCookie: !parent && Boolean(browser.globalSessionToken),
            completion,
            ttl: continuationTtl,
            ...(reauth || saved.reauthFrom ? { reauth: true } : {}),
          };
        },
        prepareWechatQrCompletion,
        async resume(
          handle: string,
          browser: OidcBrowserInput,
          restoreUiLocales?: (value: string) => void,
        ): Promise<OidcAuthorizationResult> {
          const { saved, observedClient } = await continuation(handle, browser);
          if (saved.uiLocales) restoreUiLocales?.(saved.uiLocales);
          return options.kernel.run(async (sessions): Promise<OidcAuthorizationResult> => {
            const parent = await root(sessions, browser.globalSessionToken);
            if (!parent) {
              throw new OidcProtocolError(
                "login_required",
                "No valid session",
                400,
                undefined,
                Boolean(browser.globalSessionToken),
              );
            }
            const requiresProof = saved.reauthFrom
              ? saved.completionDigest !== null
              : needsReauthentication(saved.authorization, parent);
            if (
              needsContinuationReauthentication(saved.authorization.maxAge, saved.reauthFrom, parent) ||
              (requiresProof && !hasFirstLoginProof(saved.completionDigest, browser.completion, parent))
            ) {
              return loginRequired(saved.authorization);
            }
            return await completeAuthorization(sessions, saved.authorization, parent, observedClient, {
              handle,
              browserBinding: browser.browserBinding ?? "",
            });
          });
        },
        async clientMetadata(clientId: string) {
          const { ssoConfig: config } = await client(clientId);
          const methods = getClientSsoTokenEndpointAuthMethods(config);
          return {
            client_id: clientId,
            token_endpoint_auth_methods: [...methods],
            token_endpoint_auth_method: methods[0],
            redirect_uris: [...config.redirectUris],
            scope: config.allowedScopes.join(" "),
          };
        },
      };
    },
    discovery(issuer: string) {
      return {
        issuer,
        authorization_response_iss_parameter_supported: true,
        authorization_endpoint: `${issuer}/auth`,
        response_types_supported: ["code"],
        response_modes_supported: ["query", "fragment", "form_post"],
        grant_types_supported: [...OIDC_FIXED_PROTOCOL_CAPABILITIES.grantTypes],
        scopes_supported: [...OIDC_SUPPORTED_SCOPES],
        claims_supported: [
          "sub",
          "sid",
          "iss",
          "aud",
          "exp",
          "iat",
          "auth_time",
          "nonce",
          "amr",
          "preferred_username",
          "name",
          "phone_number",
          "iam:custom_attributes",
          "iam:employments",
          "iam:authorization",
        ],
        code_challenge_methods_supported: ["S256"],
        subject_types_supported: ["public"],
        claims_parameter_supported: false,
        request_parameter_supported: false,
        request_uri_parameter_supported: false,
      };
    },
  };
}
export type OidcAuthorization = ReturnType<typeof createOidcAuthorizationCore>;
