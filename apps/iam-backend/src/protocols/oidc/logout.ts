import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { RevocationResult, SessionKernel } from "@backend/identity/session-kernel";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { ClientCodeSchema, ClientSsoProtocol } from "@iam/contracts-core";
import { z } from "zod";
import { OidcProtocolError } from "./errors";
import { createOidcLogoutState } from "./logout-state";
import type { OidcHintVerificationPort } from "./signing";
import type { OidcStateRedis } from "./state";
import { digest, randomHandle } from "./state";

export interface OidcLogoutOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: OidcStateRedis;
  namespace: string;
  verification: OidcHintVerificationPort;
  confirmationTtlSeconds: number;
}
export interface OidcLogoutBrowser {
  globalSessionToken?: string;
  binding?: string;
  handle?: string;
}
export interface OidcLogoutEffect {
  choice: "confirm" | "cancel";
  revocation: RevocationResult | null;
}
export type OidcLogoutBeginResult =
  | {
      kind: "redirect";
      redirectUri: string;
      clearGlobalSessionCookie: boolean;
      effect: OidcLogoutEffect;
    }
  | {
      kind: "confirm";
      handle: string;
      xsrf: string;
      binding: string;
      ttl: number;
      redirectUri: string | null;
      clientName: string | null;
      clearGlobalSessionCookie: boolean;
    };
export class OidcLogoutFailure extends Error {
  constructor(readonly revocation: RevocationResult) {
    super("OIDC logout could not be confirmed");
  }
}
function invalid(description: string): never {
  throw new OidcProtocolError("invalid_request", description);
}

function logoutRedirect(redirectUri: string | null, state: string | null) {
  if (redirectUri === null) return "/oidc/session/end/success";
  const target = new URL(redirectUri);
  if (state !== null) target.searchParams.set("state", state);
  return target.href;
}

export function createOidcLogout(options: OidcLogoutOptions) {
  const ttl = z.number().int().positive().parse(options.confirmationTtlSeconds);
  const store = createOidcLogoutState(options.redis, options.namespace);
  return {
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
      async function client(clientId: string) {
        if (!ClientCodeSchema.safeParse(clientId).success) invalid("Invalid client_id");
        const result = await options.clients.acquire(clientId);
        if (result.kind !== "present" || result.value.clientCode !== clientId)
          throw new OidcProtocolError("invalid_client", "Unknown client");
        // Logout remains available during Maintenance and SSO disablement.
        if (result.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc)
          throw new OidcProtocolError("invalid_client", "Client is not configured for OIDC");
        return { ssoConfig: result.value.ssoConfig, clientName: result.value.clientName };
      }
      async function root(token?: string) {
        if (!token) return null;
        const result = await sessions.resolveUserSession(token);
        if (result.status === "corrupt")
          throw new OidcProtocolError("temporarily_unavailable", "Session state unavailable", 503);
        return result.status === "resolved" ? result.value : null;
      }
      return {
        async begin(parameters: URLSearchParams, browser: OidcLogoutBrowser): Promise<OidcLogoutBeginResult> {
          for (const key of [
            "id_token_hint",
            "client_id",
            "post_logout_redirect_uri",
            "state",
            "ui_locales",
            "logout_hint",
          ]) {
            if (parameters.getAll(key).length > 1) invalid(`Duplicate parameter: ${key}`);
          }
          const token = parameters.get("id_token_hint");
          const redirectUri = parameters.get("post_logout_redirect_uri");
          const state = parameters.get("state");
          let clientId = parameters.get("client_id");
          let hint = null;
          if (token !== null) {
            if (!token) invalid("Invalid id_token_hint");
            let claims: Awaited<ReturnType<typeof options.verification.verifyLogoutHint>>;
            try {
              claims = await options.verification.verifyLogoutHint(token, issuer);
            } catch {
              invalid("Invalid id_token_hint");
            }
            if (clientId !== null && clientId !== claims.clientId) invalid("client_id does not match id_token_hint");
            clientId = claims.clientId;
            hint = { digest: digest(token), subjectIdentifier: claims.subjectIdentifier };
          }
          if (redirectUri !== null && !clientId)
            invalid("id_token_hint or client_id is required for post_logout_redirect_uri");
          const loadedClient = clientId !== null ? await client(clientId) : null;
          if (redirectUri !== null && !loadedClient?.ssoConfig.postLogoutRedirectUris.includes(redirectUri))
            invalid("post_logout_redirect_uri must exactly match a registered URI");
          const observed = await root(browser.globalSessionToken);
          if (!observed) {
            return {
              kind: "redirect",
              redirectUri: logoutRedirect(redirectUri, state),
              clearGlobalSessionCookie: Boolean(browser.globalSessionToken),
              effect: { choice: "confirm", revocation: null },
            };
          }
          if (hint && hint.subjectIdentifier !== observed.userSession.subjectIdentifier)
            invalid("id_token_hint does not match the current session");

          const binding = randomHandle();
          const saved = await store.save({ issuer, clientId, hint, redirectUri, state }, binding, ttl);
          return {
            kind: "confirm",
            ...saved,
            binding,
            ttl,
            redirectUri,
            clientName: loadedClient?.clientName ?? null,
            clearGlobalSessionCookie: false,
          };
        },
        async confirm(parameters: URLSearchParams, browser: OidcLogoutBrowser) {
          for (const key of ["xsrf", "logout"]) {
            if (parameters.getAll(key).length > 1) invalid(`Duplicate parameter: ${key}`);
          }
          const { handle = "", binding = "" } = browser;
          const saved = await store.read(handle, binding, parameters.get("xsrf") ?? "");
          if (!saved || saved.value.issuer !== issuer) invalid("Logout request is invalid or expired");
          const confirmed = parameters.get("logout") === "yes";
          const observed = confirmed ? await root(browser.globalSessionToken) : null;
          const subjectMismatch =
            saved.value.hint !== null &&
            observed !== null &&
            saved.value.hint.subjectIdentifier !== observed.userSession.subjectIdentifier;
          if (confirmed && !subjectMismatch && saved.value.clientId) await client(saved.value.clientId);
          if (!(await store.consume(handle, saved.raw))) invalid("Logout request has already been used");
          if (subjectMismatch) invalid("id_token_hint does not match the current session");
          if (!confirmed) {
            return {
              redirectUri: "/oidc/session/end/cancelled",
              clearGlobalSessionCookie: false,
              effect: { choice: "cancel", revocation: null } satisfies OidcLogoutEffect,
            };
          }
          const revocation = observed ? await sessions.revokeObservedUserSession(observed) : null;
          if (revocation && !["terminated", "already_terminated", "missing", "expired"].includes(revocation.status)) {
            throw new OidcLogoutFailure(revocation);
          }
          return {
            redirectUri: logoutRedirect(saved.value.redirectUri, saved.value.state),
            clearGlobalSessionCookie: true,
            effect: { choice: "confirm", revocation } satisfies OidcLogoutEffect,
          };
        },
      };
    },
    discovery: (issuer: string) => ({ end_session_endpoint: `${issuer}/session/end` }),
  };
}
export type OidcLogout = ReturnType<typeof createOidcLogout>;
