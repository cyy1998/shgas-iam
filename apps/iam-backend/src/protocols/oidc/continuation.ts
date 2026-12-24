import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { AuthenticatedRoot, SessionKernel, SessionScope } from "@backend/identity/session-kernel/core";
import { resolveOptionalPermittedRootSession } from "@backend/identity/subject-access/core";
import { isAuthenticationTooOld } from "@backend/platform/runtime/reauth";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { OidcProtocolError } from "./errors";
import type { OidcContinuation } from "./wire";

interface OidcContinuationOptions {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
}

export interface OidcContinuationStore {
  readContinuation(handle: string, binding: string): Promise<{ saved: OidcContinuation; expiresAt: number } | null>;
}

export function authenticationDecision(
  { authentication, authorization: { maxAge }, hintedSubject }: Omit<OidcContinuation, "version">,
  parent: AuthenticatedRoot | null,
): "continue" | "login" | "restart" {
  const subjectMatches = parent && (hintedSubject === undefined || hintedSubject === parent.subject.subjectIdentifier);
  if (
    authentication.kind === "authenticated" &&
    (!subjectMatches || authentication.userSessionId !== parent.userSession.userSessionId)
  )
    return "restart";
  if (!subjectMatches || authentication.kind === "required") return "login";
  if (maxAge !== undefined && maxAge > 0 && isAuthenticationTooOld(maxAge, parent)) return "login";
  return "continue";
}

export interface OidcBrowserInput {
  globalSessionToken?: string;
  browserBinding?: string;
}
function invalid(description: string): never {
  throw new OidcProtocolError("invalid_request", description);
}

export function createOidcAuthorizationContext(options: OidcContinuationOptions, state: OidcContinuationStore) {
  return {
    forIssuer(issuer: string) {
      async function client(clientId: string) {
        const snapshot = await options.clients.acquire(clientId);
        if (snapshot.kind !== "present" || snapshot.value.clientCode !== clientId)
          throw new OidcProtocolError("invalid_client", "Unknown client");
        if (snapshot.value.status === ClientStatus.Maintenance)
          throw new OidcProtocolError("temporarily_unavailable", "Client is under maintenance", 503);
        if (
          snapshot.value.status !== ClientStatus.Enable ||
          !snapshot.value.ssoEnabled ||
          snapshot.value.ssoConfig?.protocol !== ClientSsoProtocol.Oidc
        ) {
          throw new OidcProtocolError("unauthorized_client", "Client is not enabled for OIDC");
        }
        const { ssoConfig, clientName, admissionEnabled, admissionFilter } = snapshot.value;
        return { ssoConfig, clientName, admissionEnabled, admissionFilter };
      }
      async function root(sessions: SessionScope, token?: string, failOnIdentityMismatch = false) {
        const outcome = await resolveOptionalPermittedRootSession(sessions, token);
        switch (outcome.status) {
          case "resolved":
            return outcome.observation;
          case "absent":
            return null;
          case "storage_error":
            throw outcome.error;
          case "denied":
            if (failOnIdentityMismatch && outcome.error.reason === "identity_mismatch") {
              throw new OidcProtocolError("temporarily_unavailable", "Session state unavailable", 503);
            }
            return null;
        }
      }
      async function continuation(handle: string, browser: OidcBrowserInput) {
        const record = await state.readContinuation(handle, browser.browserBinding ?? "");
        if (!record || record.saved.authorization.issuer !== issuer) invalid("Login request is invalid or expired");
        const observedClient = await client(record.saved.authorization.clientId);
        return { ...record, observedClient };
      }
      async function inspectSession(saved: OidcContinuation, token?: string) {
        const parent = await options.kernel.run((sessions) => root(sessions, token, true));
        return { parent, decision: authenticationDecision(saved, parent) };
      }
      return {
        client,
        root,
        continuation,
        inspectSession,
        async inspectLoginContinuation(handle: string, browser: OidcBrowserInput) {
          const { saved, observedClient, expiresAt } = await continuation(handle, browser);
          const { parent, decision } = await inspectSession(saved, browser.globalSessionToken);
          return {
            clientCode: saved.authorization.clientId,
            clientName: observedClient.clientName,
            expiresAt,
            decision,
            saved,
            clearGlobalSessionCookie: !parent && Boolean(browser.globalSessionToken),
            ...(parent && decision === "login" ? { existingSessionToken: browser.globalSessionToken } : {}),
          };
        },
      };
    },
  };
}
