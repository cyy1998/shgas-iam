import { acquireIamRootClient, type ClientSnapshotReader } from "@backend/identity/client-snapshot";
import { type SessionKernel, SessionStorageError, type UserSessionObservation } from "@backend/identity/session-kernel";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "./errors";
import { type SubjectAccessOperation, SubjectAccessOperationDeniedError } from "./operation";

type ScopedSessions = ReturnType<SessionKernel<SubjectAccessOperation>["forOperation"]>;

export type OptionalRootSessionOutcome =
  | { readonly status: "resolved"; readonly observation: UserSessionObservation }
  | { readonly status: "absent" }
  | { readonly status: "corrupt" }
  | { readonly status: "storage_error"; readonly error: SessionStorageError }
  | { readonly status: "disabled"; readonly error: SubjectAccessDisabledError }
  | { readonly status: "unauthorized"; readonly error: AuthzUnauthorizedError }
  | { readonly status: "denied"; readonly error: SubjectAccessOperationDeniedError };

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
): Promise<OptionalRootSessionOutcome> {
  if (!token) return { status: "absent" };
  let result: Awaited<ReturnType<ScopedSessions["resolveUserSession"]>>;
  try {
    result = await sessions.resolveUserSession(token);
  } catch (error) {
    if (error instanceof SessionStorageError) return { status: "storage_error", error };
    if (error instanceof AuthzUnauthorizedError) return { status: "unauthorized", error };
    throw error;
  }
  if (result.status === "corrupt") return { status: "corrupt" };
  if (result.status !== "resolved") return { status: "absent" };
  try {
    await acquireRootPermission(operation, result.value);
  } catch (error) {
    if (error instanceof SubjectAccessOperationDeniedError) return { status: "denied", error };
    if (error instanceof SubjectAccessDisabledError) return { status: "disabled", error };
    if (error instanceof AuthzUnauthorizedError) return { status: "unauthorized", error };
    throw error;
  }
  return { status: "resolved", observation: result.value };
}

async function readRootSessionForService(sessions: Pick<ScopedSessions, "resolveUserSession">, token: string) {
  let result: Awaited<ReturnType<ScopedSessions["resolveUserSession"]>>;
  try {
    result = await sessions.resolveUserSession(token);
  } catch (error) {
    if (error instanceof SessionStorageError) throw new SubjectAccessUnavailableError();
    throw error;
  }
  if (result.status === "corrupt") throw new SubjectAccessUnavailableError();
  return result.status === "resolved" ? result.value : null;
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
      const readRoot = (token: string) => readRootSessionForService(sessions, token);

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
        async resolveOptionalPermittedRoot(token: string) {
          const outcome = await resolveOptionalPermittedRootSession(sessions, operation, token);
          switch (outcome.status) {
            case "resolved":
              return outcome.observation;
            case "absent":
            case "unauthorized":
              return null;
            case "corrupt":
            case "storage_error":
              throw new SubjectAccessUnavailableError();
            case "disabled":
              throw outcome.error;
            case "denied":
              if (outcome.error.reason === "identity_mismatch") throw new SubjectAccessUnavailableError(outcome.error);
              return null;
          }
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
