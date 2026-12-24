import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type AuthenticatedClient,
  type ClientSessionTarget,
  type SessionResolution,
  type SessionScope,
  SessionStorageError,
} from "@backend/identity/session-kernel/core";
import { SubjectAccessDisabledError, SubjectAccessUnavailableError } from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "../protocol-validation.error";

export function mapSessionStorageError(error: unknown): never {
  if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError(error);
  throw error;
}

export async function authenticateCustomSsoClientSession(
  sessions: Pick<SessionScope, "authenticateClient">,
  target: ClientSessionTarget,
) {
  const resolved = await sessions.authenticateClient(target).catch(mapSessionStorageError);
  return requireCustomSsoClientSession(resolved);
}

export function requireCustomSsoClientSession(resolved: SessionResolution<AuthenticatedClient>) {
  if (resolved.status === "user_disabled" || resolved.status === "version_stale")
    throw new SubjectAccessDisabledError();
  if (resolved.status !== "resolved") throw new AuthzUnauthorizedError();
  return resolved.value;
}

export async function authenticateCustomSsoToken({
  sessions,
  clients,
  bearer,
  clientCode,
}: {
  sessions: Pick<SessionScope, "verifyAccessToken">;
  clients: ClientSnapshotReader;
  bearer: string;
  clientCode: string;
}) {
  const { ssoConfig: config } = await acquireCustomSsoClient(clients, clientCode);
  const token = await sessions.verifyAccessToken({ bearer, protocol: "custom_sso" }).catch(mapSessionStorageError);
  if (!token) throw new AuthzUnauthorizedError();
  if (token.observation.clientSession.clientId !== clientCode) throw new CustomSsoRequestMismatchError();

  return { observation: token.observation, config };
}
