import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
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

export function mapSessionStorageError(error: unknown): never {
  if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError(error);
  throw error;
}

export async function resolvePermittedClientSession(
  sessions: ScopedSessions,
  operation: SubjectAccessOperation,
  target: ClientSessionTarget,
) {
  const resolved = await sessions.resolveClientSessionForUse(target).catch(mapSessionStorageError);
  if (resolved.status === "user_disabled" || resolved.status === "version_stale")
    throw new SubjectAccessDisabledError();
  if (resolved.status !== "resolved") throw new AuthzUnauthorizedError();
  await operation.acquireForSession(resolved.value);
  return { observation: resolved.value };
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
  const token = await sessions.verifyAccessToken({ bearer, protocol: "custom_sso" }).catch(mapSessionStorageError);
  if (!token) throw new AuthzUnauthorizedError();
  if (token.observation.clientSession.clientId !== clientCode) throw new CustomSsoRequestMismatchError();

  await operation.acquireForSession(token.observation);
  const access = { observation: token.observation };
  return { access, config };
}
