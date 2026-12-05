import { acquireIamRootClient, type ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { type SessionKernel, SessionStorageError, type UserSessionObservation } from "@backend/identity/session-kernel";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "./errors";
import { type SubjectAccessOperation, SubjectAccessOperationDeniedError } from "./operation";

type ScopedSessions = ReturnType<SessionKernel<SubjectAccessOperation>["forOperation"]>;

interface RootLookupOptions {
  corruptError?: () => Error;
  onLookupError?: (error: unknown) => null;
}

interface OptionalRootOptions extends RootLookupOptions {
  onPermissionError?: (error: unknown) => null;
}

async function readRootSession(
  sessions: Pick<ScopedSessions, "resolveUserSession">,
  token: string,
  { corruptError = () => new SubjectAccessUnavailableError(), onLookupError }: RootLookupOptions = {},
) {
  let result: Awaited<ReturnType<ScopedSessions["resolveUserSession"]>>;
  try {
    result = await sessions.resolveUserSession(token);
  } catch (error) {
    if (onLookupError) return onLookupError(error);
    throw error;
  }
  if (result.status === "corrupt") throw corruptError();
  return result.status === "resolved" ? result.value : null;
}

function acquireRootPermission(operation: SubjectAccessOperation, { userSession }: UserSessionObservation) {
  return operation.acquireForSession({
    principalSessionId: userSession.userSessionId,
    subjectIdentifier: userSession.subjectIdentifier,
    subjectContext: userSession.subjectContext,
  });
}

export async function resolveOptionalPermittedRootSession(
  sessions: Pick<ScopedSessions, "resolveUserSession">,
  operation: SubjectAccessOperation,
  token: string | undefined,
  options?: OptionalRootOptions,
) {
  if (!token) return null;
  const root = await readRootSession(sessions, token, options);
  if (!root) return null;
  try {
    await acquireRootPermission(operation, root);
  } catch (error) {
    if (options?.onPermissionError) return options.onPermissionError(error);
    if (error instanceof SubjectAccessDisabledError) return null;
    throw error;
  }
  return root;
}

function mapRootStorageError(error: unknown): never {
  if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
  throw error;
}

function onOptionalRootPermissionError(error: unknown): null {
  if (error instanceof AuthzUnauthorizedError) return null;
  if (error instanceof SubjectAccessOperationDeniedError) {
    if (error.reason === "identity_mismatch") throw new SubjectAccessUnavailableError(error);
    return null;
  }
  throw error;
}

interface RootClientOptions {
  rejectedMessage?: string;
}

export function createIamRootSessionService({
  kernel,
  clients,
}: {
  kernel: SessionKernel<SubjectAccessOperation>;
  clients: ClientSnapshotReader;
}) {
  return {
    forOperation(operation: SubjectAccessOperation) {
      const sessions = kernel.forOperation(operation);
      const readRoot = (token: string) => readRootSession(sessions, token, { onLookupError: mapRootStorageError });

      async function resolvePermittedRoot(token: string) {
        const observation = await readRoot(token);
        if (!observation) throw new AuthzUnauthorizedError("未登录");
        await acquireRootPermission(operation, observation);
        return { observation };
      }

      async function acceptClient(options?: RootClientOptions) {
        const client = await acquireIamRootClient(clients);
        if (client.kind === "maintenance") throw new AuthzMaintenanceError();
        if (client.kind !== "accepted") throw new IamRootClientUnauthorizedError(options?.rejectedMessage);
        return client.config;
      }

      return {
        resolvePermittedRoot,
        resolveOptionalPermittedRoot(token: string) {
          return resolveOptionalPermittedRootSession(sessions, operation, token, {
            onLookupError(error) {
              if (error instanceof AuthzUnauthorizedError) return null;
              return mapRootStorageError(error);
            },
            onPermissionError: onOptionalRootPermissionError,
          });
        },
        acceptClient,
        async authenticateRoot(token: string, options?: RootClientOptions) {
          const { observation } = await resolvePermittedRoot(token);
          const config = await acceptClient(options);
          return { observation, config };
        },
        async logout(token?: string, onMissingRoot?: (token: string) => Promise<unknown>) {
          if (!token) return true;
          const root = await readRoot(token);
          if (!root) {
            await onMissingRoot?.(token);
            return true;
          }
          const result = await sessions.revokeObservedUserSession(root);
          if (result.status === "failed" || result.status === "unknown") throw new SubjectAccessUnavailableError();
          return true;
        },
      };
    },
  };
}
