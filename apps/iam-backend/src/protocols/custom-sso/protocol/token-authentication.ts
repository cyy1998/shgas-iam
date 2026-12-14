import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type ClientSessionObservation,
  type ClientSessionTarget,
  type SessionKernel,
  SessionStorageError,
} from "@backend/identity/session-kernel/core";
import {
  SubjectAccessDisabledError,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access/core";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "../protocol-validation.error";

type ScopedSessions = ReturnType<SessionKernel<SubjectAccessOperation>["forOperation"]>;

export async function resolvePermittedClientSession(
  sessions: ScopedSessions,
  operation: SubjectAccessOperation,
  target: ClientSessionTarget,
) {
  let resolved: Awaited<ReturnType<ScopedSessions["resolveClientSessionForUse"]>>;
  try {
    resolved = await sessions.resolveClientSessionForUse(target);
  } catch (error) {
    if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
    throw error;
  }
  if (resolved.status !== "resolved") {
    const root = await sessions.resolveUserSessionById(target.userSessionId);
    if (root.status === "user_disabled" || root.status === "version_stale") throw new SubjectAccessDisabledError();
    throw new AuthzUnauthorizedError();
  }
  await operation.acquireForSession(resolved.value);
  return { observation: resolved.value };
}

export function matchesSessionInstances(
  record: { userSessionInstance: string; clientSessionInstance: string },
  observation: ClientSessionObservation,
) {
  return (
    record.userSessionInstance === observation.userSession.instance &&
    record.clientSessionInstance === observation.clientSession.instance
  );
}

export async function authenticateCustomSsoToken({
  sessions,
  operation,
  clients,
  bearer,
  clientCode,
}: {
  sessions: ScopedSessions;
  operation: SubjectAccessOperation;
  clients: ClientSnapshotReader;
  bearer: string;
  clientCode: string;
}) {
  const { ssoConfig: config } = await acquireCustomSsoClient(clients, clientCode);
  const token = await sessions.verifyAccessToken({ bearer, protocol: "custom_sso" }).catch(() => {
    throw new SubjectAccessUnavailableError();
  });
  if (!token) throw new AuthzUnauthorizedError();
  if (token.observation.clientSession.clientId !== clientCode) throw new CustomSsoRequestMismatchError();

  await operation.acquireForSession(token.observation);
  const access = { observation: token.observation };
  return { access, config };
}
