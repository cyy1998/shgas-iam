import { acquireIamRootClient, type ClientSnapshotReader } from "@backend/identity/client-snapshot";
import {
  type AuthenticatedRoot,
  type SessionKernel,
  type SessionScope,
  SessionStorageError,
} from "@backend/identity/session-kernel/core";
import { AuthzMaintenanceError, AuthzUnauthorizedError } from "@backend/platform/runtime/errors";
import { IamRootClientUnauthorizedError, SubjectAccessDisabledError, SubjectAccessUnavailableError } from "./errors";

export type OptionalRootSessionOutcome =
  | { readonly status: "resolved"; readonly observation: AuthenticatedRoot }
  | { readonly status: "absent" }
  | { readonly status: "storage_error"; readonly error: SessionStorageError }
  | { readonly status: "denied"; readonly error: SubjectAccessDisabledError };

function denied(status: "user_disabled" | "version_stale") {
  return new SubjectAccessDisabledError(status === "version_stale" ? "session_generation_stale" : status);
}
export async function resolveOptionalPermittedRootSession(
  sessions: Pick<SessionScope, "authenticateRoot">,
  token: string | Buffer | undefined,
): Promise<OptionalRootSessionOutcome> {
  if (!token) return { status: "absent" };
  try {
    const result = await sessions.authenticateRoot(token);
    if (result.status === "user_disabled" || result.status === "version_stale")
      return { status: "denied", error: denied(result.status) };
    if (result.status !== "resolved") return { status: "absent" };
    return { status: "resolved", observation: result.value };
  } catch (error) {
    if (error instanceof SessionStorageError) return { status: "storage_error", error };
    if (error instanceof SubjectAccessDisabledError) return { status: "denied", error };
    throw error;
  }
}

export async function resolvePermittedRootSession(sessions: Pick<SessionScope, "authenticateRoot">, token: string) {
  const result = await resolveOptionalPermittedRootSession(sessions, token);
  switch (result.status) {
    case "resolved":
      return result.observation;
    case "absent":
      return null;
    case "storage_error":
      throw new SubjectAccessUnavailableError(result.error);
    case "denied":
      throw result.error;
  }
}

interface RootClientOptions {
  rejectedMessage?: string;
}

export function createIamRootSessionService({
  kernel,
  clients,
}: {
  kernel: SessionKernel;
  clients: ClientSnapshotReader;
}) {
  async function acceptClient(options?: RootClientOptions) {
    const client = await acquireIamRootClient(clients);
    if (client.kind === "maintenance") throw new AuthzMaintenanceError();
    if (client.kind !== "accepted") throw new IamRootClientUnauthorizedError(options?.rejectedMessage);
    return client.config;
  }

  return {
    async resolveOptionalPermittedRoot(token: string) {
      const outcome = await kernel.run((sessions) => resolveOptionalPermittedRootSession(sessions, token));
      switch (outcome.status) {
        case "resolved":
          return {
            subjectIdentifier: outcome.observation.subject.subjectIdentifier,
            remainingSeconds: outcome.observation.remainingSeconds,
          };
        case "absent":
          return null;
        case "storage_error":
          throw new SubjectAccessUnavailableError(outcome.error);
        case "denied":
          if (outcome.error.reason === "identity_mismatch") throw new SubjectAccessUnavailableError(outcome.error);
          return null;
      }
    },
    acceptClient,
    async authenticateRoot(token: string, options?: RootClientOptions) {
      return kernel.run(async (sessions) => {
        const root = await resolvePermittedRootSession(sessions, token);
        if (!root) throw new AuthzUnauthorizedError("未登录");
        const config = await acceptClient(options);
        return { subjectIdentifier: root.subject.subjectIdentifier, config };
      });
    },
    async logout(token?: string, onMissingRoot?: (token: string) => Promise<unknown>) {
      if (!token) return true;
      return kernel.run(async (sessions) => {
        const root = await sessions.findLogoutTarget(token, "root").catch((cause: unknown) => {
          if (cause instanceof SessionStorageError) throw new SubjectAccessUnavailableError(cause);
          throw cause;
        });
        if (!root) {
          await onMissingRoot?.(token);
          return true;
        }
        const result = await root.revoke("custom_sso_logout");
        if (result.status === "unknown") throw new SubjectAccessUnavailableError();
        return true;
      });
    },
  };
}
