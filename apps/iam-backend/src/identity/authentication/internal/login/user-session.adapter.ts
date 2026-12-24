import type { SessionKernel, SessionScope, UserSessionObservation } from "@backend/identity/session-kernel/core";
import type { LoginIdentity } from "@backend/identity/subject-access/core";
import type { Database, SqlSession } from "@backend/platform/db";
import type { LoginAuthentication } from "./login-session";

interface LoginDependencies {
  db: Database;
  kernel: SessionKernel;
  checkLogin(subjectIdentifier: string): Promise<LoginIdentity>;
}

export function createLoginSessions(deps: LoginDependencies) {
  return forRequest.bind(null, deps);
}

export type LoginSessions = ReturnType<typeof forRequest>;

function forRequest(
  { db, kernel, checkLogin }: LoginDependencies,
  existingSessionToken?: string,
  complete?: (userSessionId: string, tx: SqlSession) => Promise<void>,
) {
  async function commit<T extends { observation: UserSessionObservation } | null>(
    write: (tx?: SqlSession) => Promise<T>,
  ) {
    if (!complete) return write();
    return db.transaction(async (tx) => {
      const result = await write(tx);
      if (result) await complete(result.observation.userSession.userSessionId, tx);
      return result;
    });
  }

  async function issuePrincipalSession(
    sessions: SessionScope,
    login: LoginIdentity,
    authentication: LoginAuthentication,
    beforeDelivery?: () => Promise<void>,
  ) {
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
      const refreshed = await commit(async (tx) => {
        const result = await sessions.reauthenticateObservedUserSession(previous, authentication.amr, tx);
        return result.status === "reauthenticated" ? { observation: result.value } : null;
      });
      if (refreshed) {
        await beforeDelivery?.();
        return { token: existingSessionToken, remainingSeconds: refreshed.observation.remainingSeconds };
      }
    }

    const create = await sessions.prepareUserSession({ ...authentication, ...login });
    const { bearer, observation } = await commit(create);
    try {
      await beforeDelivery?.();
    } catch (error) {
      if ((await sessions.revokeObservedUserSession(observation)).status === "unknown") {
        throw new AggregateError(
          [error, new Error("Undelivered session revocation was not confirmed")],
          "Login completion and session cleanup failed",
        );
      }
      throw error;
    }
    if (previous) await sessions.revokeObservedUserSession(previous);
    return { token: bearer, remainingSeconds: observation.remainingSeconds };
  }

  return {
    async createPrincipalSession(subjectIdentifier: string, authentication: LoginAuthentication) {
      const login = await checkLogin(subjectIdentifier);
      return kernel.run((sessions) => issuePrincipalSession(sessions, login, authentication));
    },
    async createClaimedPrincipalSession(
      subjectIdentifier: string,
      authentication: LoginAuthentication,
      claim: () => Promise<boolean>,
      beforeDelivery: () => Promise<void>,
    ) {
      const login = await checkLogin(subjectIdentifier);
      if (!(await claim())) return null;
      return kernel.run((sessions) => issuePrincipalSession(sessions, login, authentication, beforeDelivery));
    },
  };
}
