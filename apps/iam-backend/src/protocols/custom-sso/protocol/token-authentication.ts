import type { ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type ClientSessionObservation,
  type ClientSessionTarget,
  type SessionKernel,
  SessionStorageError,
} from "@backend/identity/session-kernel";
import {
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  SubjectAccessUnavailableError,
} from "@backend/identity/subject-access";
import { AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { acquireCustomSsoClient } from "../internal/traffic-gate";
import { CustomSsoRequestMismatchError } from "../protocol-validation.error";
import type { CustomSsoStateRedis } from "./state-redis";
import { type CustomSsoTokenRecord, createCustomSsoTokenState } from "./token-state";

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
  if (resolved.status === "corrupt") throw new SubjectAccessUnavailableError();
  if (resolved.status !== "resolved") throw new AuthzUnauthorizedError();
  const root = resolved.value.userSession;
  await operation.acquireForSession({
    principalSessionId: root.userSessionId,
    subjectIdentifier: root.subjectIdentifier,
    subjectContext: root.subjectContext,
  });
  return { observation: resolved.value };
}

export function matchesSessionInstances(
  record: Pick<CustomSsoTokenRecord, "userSessionInstance" | "clientSessionInstance">,
  observation: ClientSessionObservation,
) {
  return (
    record.userSessionInstance === observation.userSession.instance &&
    record.clientSessionInstance === observation.clientSession.instance
  );
}

type TokenState = Pick<ReturnType<typeof createCustomSsoTokenState>, "read">;

export async function authenticateCustomSsoToken({
  tokens,
  sessions,
  operation,
  clients,
  bearer,
  clientCode,
  purpose,
}: {
  tokens: TokenState;
  sessions: ScopedSessions;
  operation: SubjectAccessOperation;
  clients: ClientSnapshotReader;
  bearer: string;
  clientCode: string;
  purpose?: CustomSsoTokenRecord["purpose"];
}) {
  const token = await tokens.read(bearer);
  if (!token) throw new AuthzUnauthorizedError();
  const { record } = token;
  if (record.clientCode !== clientCode || (purpose !== undefined && record.purpose !== purpose)) {
    throw new CustomSsoRequestMismatchError();
  }
  const access = await resolvePermittedClientSession(sessions, operation, {
    userSessionId: record.userSessionId,
    clientSessionId: record.clientSessionId,
    clientId: clientCode,
  });
  if (!matchesSessionInstances(record, access.observation)) throw new AuthzUnauthorizedError();
  const { ssoConfig: config } = await acquireCustomSsoClient(clients, clientCode);
  return { access, config };
}

export function createCustomSsoPublicTokenAuthenticator({
  kernel,
  clients,
  redis,
  namespace,
}: {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
  redis: CustomSsoStateRedis;
  namespace: string;
}) {
  const tokens = createCustomSsoTokenState(redis, namespace);
  return {
    forOperation(operation: SubjectAccessOperation) {
      requireSubjectAccessOperation(operation);
      const sessions = kernel.forOperation(operation);
      return {
        async authenticatePublicToken(bearer: string, clientCode: string) {
          const { access } = await authenticateCustomSsoToken({
            tokens,
            sessions,
            operation,
            clients,
            bearer,
            clientCode,
          });
          return {
            authenticationContext: {
              subjectIdentifier: access.observation.userSession.subjectIdentifier,
              authenticatedClientCode: clientCode,
            },
            subjectDeliveryCapability: undefined,
          };
        },
      };
    },
  };
}
