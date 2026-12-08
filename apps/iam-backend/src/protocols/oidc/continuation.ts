import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import type { SessionKernel, UserSessionObservation } from "@backend/identity/session-kernel";
import {
  requireSubjectAccessOperation,
  resolveOptionalPermittedRootSession,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { ClientSsoProtocol, ClientStatus } from "@iam/contracts-core";
import { OidcProtocolError } from "./errors";
import { createOidcState, digest, type OidcContinuation, type OidcStateRedis } from "./state";

interface OidcContinuationOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: OidcStateRedis;
  namespace: string;
}

export interface OidcBrowserInput {
  globalSessionToken?: string;
  browserBinding?: string;
  completion?: string;
}
function invalid(description: string): never {
  throw new OidcProtocolError("invalid_request", description);
}

export function qrRootDigest({ userSession }: UserSessionObservation) {
  return digest(JSON.stringify([userSession.userSessionId, userSession.instance]));
}

export function isReauthSatisfied(
  reauthFrom: NonNullable<OidcContinuation["reauthFrom"]>,
  { userSession }: UserSessionObservation,
) {
  return (
    userSession.userSessionId !== reauthFrom.userSessionId ||
    userSession.instance !== reauthFrom.instance ||
    userSession.authTime > reauthFrom.authTime
  );
}

export function createOidcAuthorizationContext(options: OidcContinuationOptions) {
  const state = createOidcState(options.redis, options.namespace);
  return {
    state,
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      requireSubjectAccessOperation(operation);
      const sessions = options.kernel.forOperation(operation);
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
      async function root(token?: string, failOnIdentityMismatch = false) {
        const outcome = await resolveOptionalPermittedRootSession(sessions, operation, token);
        switch (outcome.status) {
          case "resolved":
            return outcome.observation;
          case "absent":
          case "disabled":
            return null;
          case "corrupt":
            throw new OidcProtocolError("temporarily_unavailable", "Session state unavailable", 503);
          case "storage_error":
          case "unauthorized":
            throw outcome.error;
          case "denied":
            if (failOnIdentityMismatch && outcome.error.reason === "identity_mismatch") {
              throw new OidcProtocolError("temporarily_unavailable", "Session state unavailable", 503);
            }
            return null;
        }
      }
      async function continuation(handle: string, browser: OidcBrowserInput) {
        const saved = await state.readContinuation(handle, browser.browserBinding ?? "");
        if (!saved || saved.authorization.issuer !== issuer) invalid("Login request is invalid or expired");
        const observedClient = await client(saved.authorization.clientId);
        return { saved, observedClient };
      }
      return {
        client,
        root,
        continuation,
        async inspectLoginContinuation(handle: string, browser: OidcBrowserInput) {
          const { saved, observedClient } = await continuation(handle, browser);
          const parent = await root(browser.globalSessionToken, true);
          const reauth = parent && saved.reauthFrom && !isReauthSatisfied(saved.reauthFrom, parent);
          return {
            clientCode: saved.authorization.clientId,
            clientName: observedClient.clientName,
            expiresAt: saved.expiresAt,
            root: reauth ? null : parent,
            ...(reauth ? { existingSessionToken: browser.globalSessionToken } : {}),
          };
        },
        async prepareWechatQrCompletion(
          handle: string,
          browserBinding: string,
          root: { kind: "created" | "existing"; observation: UserSessionObservation },
        ) {
          const proof =
            root.kind === "created"
              ? { kind: "qr" as const, digest: qrRootDigest(root.observation) }
              : { kind: "existing" as const };
          if (!(await state.updateCompletion(handle, browserBinding, issuer, proof)))
            invalid("Login request is invalid or expired");
        },
      };
    },
  };
}

/** Auth API inspects the browser continuation and attaches the exact QR root proof. */
export function createOidcWechatQrContinuation(options: OidcContinuationOptions) {
  const context = createOidcAuthorizationContext(options);
  return {
    forOperation(operation: SubjectAccessOperation, issuer: string) {
      const { inspectLoginContinuation, prepareWechatQrCompletion } = context.forOperation(operation, issuer);
      return { inspectLoginContinuation, prepareWechatQrCompletion };
    },
  };
}
