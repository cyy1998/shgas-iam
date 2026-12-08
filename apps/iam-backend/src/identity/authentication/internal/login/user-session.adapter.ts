import {
  type SessionKernel,
  type SessionOrigin,
  SessionStorageError,
  type UserSessionObservation,
} from "@backend/identity/session-kernel";
import type { createSubjectAccessOperations, SubjectAccessOperation } from "@backend/identity/subject-access";

type PrincipalSessionOptions = { amr?: readonly string[]; origin?: SessionOrigin; existingSessionToken?: string };

/** The credential use cases remain the only callers that supply authenticated identity. */
export function createUserSessionAuthenticationAdapter(
  kernel: SessionKernel<SubjectAccessOperation>,
  subjectAccess: Pick<ReturnType<typeof createSubjectAccessOperations>, "run">,
) {
  async function issuePrincipalSession(
    operation: SubjectAccessOperation,
    subjectContext: string,
    subjectIdentifier: string,
    options: PrincipalSessionOptions,
    beforeDelivery?: (observation: UserSessionObservation) => Promise<void>,
  ) {
    const sessions = kernel.forOperation(operation);
    const { existingSessionToken, amr = [] } = options;
    const existing =
      existingSessionToken && existingSessionToken.length <= 4096
        ? await sessions.resolveUserSession(existingSessionToken)
        : undefined;
    const previous = existing?.status === "resolved" ? existing.value : undefined;
    if (
      existingSessionToken &&
      previous?.userSession.subjectIdentifier === subjectIdentifier &&
      previous.userSession.subjectContext === subjectContext
    ) {
      const refreshed = await sessions.reauthenticateObservedUserSession(previous, amr);
      if (refreshed.status === "reauthenticated") {
        await beforeDelivery?.(refreshed.value);
        return { token: existingSessionToken, observation: refreshed.value };
      }
      if (refreshed.status === "corrupt" || refreshed.status === "mismatch") throw new SessionStorageError("failed");
    }

    const { bearer, observation } = await sessions.createUserSession({
      subjectIdentifier,
      subjectContext,
      amr: [...amr],
      origin: options.origin,
    });
    if (beforeDelivery) {
      try {
        await beforeDelivery(observation);
      } catch (error) {
        // The claim stays consumed. A root whose bearer was never sent can be revoked exactly.
        try {
          const result = await sessions.revokeObservedUserSession(observation);
          if (result.status === "failed" || result.status === "unknown") {
            throw new Error("Undelivered WeChat QR session revocation was not confirmed");
          }
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "WeChat QR completion and session cleanup failed");
        }
        throw error;
      }
    }
    if (previous) await sessions.revokeObservedUserSession(previous);
    return { token: bearer, observation };
  }

  return {
    async createPrincipalSession(subjectIdentifier: string, options: PrincipalSessionOptions = {}) {
      return await subjectAccess.run(async (operation) => {
        const subjectContext = await operation.acquireForLogin(subjectIdentifier);
        const result = await issuePrincipalSession(operation, subjectContext, subjectIdentifier, options);
        return { token: result.token, remainingSeconds: result.observation.remainingSeconds };
      });
    },
    async createClaimedPrincipalSession(
      subjectIdentifier: string,
      options: PrincipalSessionOptions,
      claim: () => Promise<boolean>,
      beforeDelivery: (observation: UserSessionObservation) => Promise<void>,
    ) {
      return await subjectAccess.run(async (operation) => {
        const subjectContext = await operation.acquireForLogin(subjectIdentifier);
        if (!(await claim())) return null;
        return await issuePrincipalSession(operation, subjectContext, subjectIdentifier, options, beforeDelivery);
      });
    },
  };
}
