import type { AuthenticatedRoot, SessionScope } from "@backend/identity/session-kernel/core";
import { resolveOptionalPermittedRootSession } from "@backend/identity/subject-access/core";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import {
  type ContinuationOptions,
  type ContinuationReader,
  authenticationDecision as decide,
  type LoginBrowser,
  loginInspection,
} from "../authentication-continuation";
import { OidcProtocolError } from "./errors";
import type { OidcContinuation } from "./wire";

export function authenticationDecision(pending: Omit<OidcContinuation, "version">, parent: AuthenticatedRoot | null) {
  const matches = pending.hintedSubject === undefined || pending.hintedSubject === parent?.subject.subjectIdentifier;
  return decide(pending, matches ? parent : null);
}

export type OidcBrowserInput = LoginBrowser;

export function createOidcAuthorizationContext(
  options: ContinuationOptions,
  state: ContinuationReader<OidcContinuation>,
  issuer: string,
) {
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
    return { clientCode: clientId, ssoConfig, clientName, admissionEnabled, admissionFilter };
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
  async function continuation(handle: string, { browserBinding }: LoginBrowser) {
    const record = await state.readContinuation(handle, browserBinding ?? "");
    if (!record || record.saved.authorization.issuer !== issuer)
      throw new OidcProtocolError("invalid_request", "Login request is invalid or expired");
    return { ...record, client: await client(record.saved.authorization.clientId) };
  }
  return {
    client,
    root,
    continuation,
    async inspectLoginContinuation(handle: string, browser: LoginBrowser) {
      const record = await continuation(handle, browser);
      const parent = await options.kernel.run((sessions) => root(sessions, browser.globalSessionToken, true));
      return loginInspection(record, authenticationDecision(record.saved, parent), parent, browser.globalSessionToken);
    },
  };
}
