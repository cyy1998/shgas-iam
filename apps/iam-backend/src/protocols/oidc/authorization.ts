import type { ClientSnapshotReader, ClientSnapshotValue } from "@backend/identity/client-snapshot";
import type { SessionKernel, UserSessionObservation } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { isValidPkceS256Challenge } from "@backend/platform/runtime/pkce";
import { isAuthenticationTooOld, needsContinuationReauthentication } from "@backend/platform/runtime/reauth";
import { buildApplicationAccessDeniedPath } from "@iam/contracts-auth";
import type { ApplicationAdmissionInput, ApplicationAdmissionResult } from "@iam/contracts-core";
import {
  ClientCodeSchema,
  getClientSsoTokenEndpointAuthMethod,
  isClientSsoPkceRequired,
  matchesRegisteredOidcRedirectUri,
  OIDC_FIXED_PROTOCOL_CAPABILITIES,
  OIDC_SUPPORTED_SCOPES,
} from "@iam/contracts-core";
import { z } from "zod";
import { createOidcAuthorizationContext, type OidcBrowserInput, qrRootDigest } from "./continuation";
import { OidcProtocolError } from "./errors";
import type { OidcHintVerificationPort } from "./signing";
import type { AcceptedAuthorization, OidcStateRedis } from "./state";
import { digest, randomHandle } from "./state";

export type { OidcBrowserInput } from "./continuation";

import type { OidcAuthorizationResponse } from "./wire";
import { OidcResponseModeSchema } from "./wire";

export interface OidcAuthorizationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: OidcStateRedis;
  namespace: string;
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
  if (!completionDigest?.startsWith("qr:")) return Boolean(completion && completionDigest === digest(completion));
  // The tagged value retains the v1 Redis record shape. Older readers fail closed for tagged proofs.
  const [, exactRoot, guard] = completionDigest.split(":");
  if (exactRoot === qrRootDigest(root)) return true;
  const amr = root.userSession.amr;
  return Boolean(
    completion && guard === digest(completion) && amr.length === 1 && (amr[0] === "pwd" || amr[0] === "sms"),
  );
}

export function createOidcAuthorization(options: OidcAuthorizationOptions) {
  const codeTtl = z.number().int().positive().parse(options.codeTtlSeconds);
  const continuationTtl = z.number().int().positive().parse(options.continuationTtlSeconds);
  const { state, forOperation } = createOidcAuthorizationContext(options);
  return {
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      const { client, root, continuation, inspectLoginContinuation, prepareWechatQrCompletion } = forOperation(
        operation,
        issuer,
      );
      const sessions = options.kernel.forOperation(operation);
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
        parent: UserSessionObservation,
        policy: AdmissionPolicy,
      ): Promise<OidcAuthorizationResult | undefined> {
        if (!policy.admissionEnabled) return;
        const outcome = await options.admission.evaluate({
          clientCode: accepted.clientId,
          subjectIdentifier: parent.userSession.subjectIdentifier,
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
        accepted: AcceptedAuthorization,
        parent: UserSessionObservation,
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
        if (opened.status !== "created" && opened.status !== "reused") {
          if (opened.status === "expired" || opened.status === "missing" || opened.status === "terminated")
            return loginRequired(accepted);
          const error = "temporarily_unavailable";
          const description = "Client session state unavailable";
          throw new OidcProtocolError(error, description, 503, {
            redirectUri: accepted.redirectUri,
            responseMode: accepted.responseMode,
            parameters: {
              ...callbackParameters(accepted.issuer, accepted.state),
              error,
              error_description: description,
            },
          });
        }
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
          userSessionInstance: userSession.instance,
          clientSessionInstance: clientSession.instance,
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
              code: `${codeId}.${userSession.userSessionId}.${clientSession.clientSessionId}`,
            },
          },
        };
      }
      return {
        async authorize(parameters: URLSearchParams, browser: OidcBrowserInput): Promise<OidcAuthorizationResult> {
          const { accepted, observedClient, hintedSubject } = await accept(parameters);
          const parent = await root(browser.globalSessionToken);
          if (
            parent &&
            !needsReauthentication(accepted, parent) &&
            (hintedSubject === undefined || hintedSubject === parent.userSession.subjectIdentifier)
          ) {
            return await completeAuthorization(accepted, parent, observedClient);
          }
          const clearGlobalSessionCookie = !parent && Boolean(browser.globalSessionToken);
          if (accepted.prompt === "none") return loginRequired(accepted, clearGlobalSessionCookie);
          const reauthFrom = parent && {
            userSessionId: parent.userSession.userSessionId,
            instance: parent.userSession.instance,
            authTime: parent.userSession.authTime,
          };
          const browserBinding = browser.browserBinding || randomHandle();
          const handle = await state.saveContinuation(
            { authorization: accepted, completionDigest: null, ...(reauthFrom ? { reauthFrom } : {}) },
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
        },
        inspectLoginContinuation,
        async checkLoginContinuation(handle: string, browser: OidcBrowserInput) {
          const { saved, observedClient } = await continuation(handle, browser);
          const { clientId: clientCode } = saved.authorization;
          const { clientName } = observedClient;
          const parent = await root(browser.globalSessionToken);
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
        async resume(handle: string, browser: OidcBrowserInput): Promise<OidcAuthorizationResult> {
          const { saved, observedClient } = await continuation(handle, browser);
          const parent = await root(browser.globalSessionToken);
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
          return await completeAuthorization(saved.authorization, parent, observedClient, {
            handle,
            browserBinding: browser.browserBinding ?? "",
          });
        },
        async clientMetadata(clientId: string) {
          const { ssoConfig: config } = await client(clientId);
          return {
            client_id: clientId,
            token_endpoint_auth_method: getClientSsoTokenEndpointAuthMethod(config),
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
export type OidcAuthorization = ReturnType<typeof createOidcAuthorization>;
