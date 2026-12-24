import type { SessionKernel, SessionOrigin, SessionScope } from "@backend/identity/session-kernel/core";
import type { LoginIdentity } from "@backend/identity/subject-access/core";
import type { LoginSessionOptions } from "./login-principal-sessions.type";

type PrincipalSessionOptions = LoginSessionOptions & { amr?: readonly string[]; origin?: SessionOrigin };

/** The credential use cases remain the only callers that supply authenticated identity. */
export function createUserSessionAuthenticationAdapter(
  kernel: SessionKernel,
  checkLogin: (subjectIdentifier: string) => Promise<LoginIdentity>,
) {
  async function issuePrincipalSession(
    sessions: SessionScope,
    login: LoginIdentity,
    options: PrincipalSessionOptions,
    beforeDelivery?: () => Promise<void>,
  ) {
    const { existingSessionToken, amr = [], bindSession } = options;
    const existing =
      existingSessionToken && existingSessionToken.length <= 4096
        ? await sessions.resolveUserSession(existingSessionToken)
        : undefined;
    const previous = existing?.status === "resolved" ? existing.value : undefined;
    if (
      existingSessionToken &&
      previous?.userSession.subjectIdentifier === login.subjectIdentifier &&
      previous.userSession.userId === login.userId &&
      previous.userSession.accessVersion === login.accessVersion
    ) {
      const refreshed = await sessions.reauthenticateObservedUserSession(previous, amr, bindSession);
      if (refreshed.status === "reauthenticated") {
        await beforeDelivery?.();
        return { token: existingSessionToken, remainingSeconds: refreshed.value.remainingSeconds };
      }
    }

    const { bearer, observation } = await sessions.createUserSession(
      {
        ...login,
        amr: [...amr],
        origin: options.origin,
      },
      bindSession,
    );
    if (beforeDelivery) {
      try {
        await beforeDelivery();
      } catch (error) {
        try {
          const result = await sessions.revokeObservedUserSession(observation);
          if (result.status === "unknown") {
            throw new Error("Undelivered session revocation was not confirmed");
          }
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Login completion and session cleanup failed");
        }
        throw error;
      }
    }
    if (previous) await sessions.revokeObservedUserSession(previous);
    return { token: bearer, remainingSeconds: observation.remainingSeconds };
  }

  return {
    async createPrincipalSession(subjectIdentifier: string, options: PrincipalSessionOptions = {}) {
      const login = await checkLogin(subjectIdentifier);
      return kernel.run((sessions) => issuePrincipalSession(sessions, login, options));
    },
    async createClaimedPrincipalSession(
      subjectIdentifier: string,
      options: PrincipalSessionOptions,
      claim: () => Promise<boolean>,
      beforeDelivery: () => Promise<void>,
    ) {
      const login = await checkLogin(subjectIdentifier);
      if (!(await claim())) return null;
      return kernel.run((sessions) => issuePrincipalSession(sessions, login, options, beforeDelivery));
    },
  };
}
