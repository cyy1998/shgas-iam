import { timingSafeEqual } from "node:crypto";
import type { DbClient } from "@backend/platform/db";
import * as pg from "../postgres";
import { deriveOidcExternalSid } from "../sid";
import {
  type ClientSession,
  clientRecord,
  type LogoutReason,
  type RevocationResult,
  SessionObservationRequiredError,
  type SessionResolution,
  type SessionRevocationReason,
  SessionStorageError,
  type UserSession,
  type UserSessionAuthentication,
  userRecord,
} from "./model";
import {
  assertSessionObservation,
  type ClientSessionObservation,
  type Observation,
  owners,
  type UserSessionObservation,
} from "./observations";

export interface SessionKernelOptions<Operation extends object> {
  db: DbClient;
  readSessionTtls: () => Promise<{ userSessionTtlSeconds: number; clientSessionTtlSeconds: number }>;
  assertOperationActive: (operation: Operation) => void;
}

export type ClientSessionTarget = { userSessionId: string; clientSessionId: string; clientId: string };

function lifetime(observedAt: number, user: UserSession, client?: ClientSession, ttlSeconds = Infinity) {
  const expiresAt = Math.min(user.expiresAt, client?.expiresAt ?? Infinity, observedAt + ttlSeconds * 1000);
  return { observedAt, expiresAt, remainingSeconds: Math.max(0, Math.floor((expiresAt - observedAt) / 1000)) };
}

export function createSessionKernel<Operation extends object>(options: SessionKernelOptions<Operation>) {
  const { readSessionTtls } = options;
  const observations = new WeakSet<Observation>();
  const sidSeeds = new WeakMap<ClientSessionObservation, Buffer | null>();
  function forOperation(operation: Operation, db: pg.SessionDb = options.db) {
    const active = () => options.assertOperationActive(operation);
    active();
    async function read<T>(work: () => Promise<T>) {
      active();
      const result = await work().catch((cause: unknown) => {
        throw new SessionStorageError("failed", { cause });
      });
      active();
      return result;
    }
    function requireObservation(observation: Observation) {
      active();
      if (!observations.has(observation)) throw new SessionObservationRequiredError();
      assertSessionObservation(operation, observation);
    }
    function observe(observedAt: number, userSession: UserSession): UserSessionObservation;
    function observe(
      observedAt: number,
      userSession: UserSession,
      clientSession: ClientSession,
      sidSeed: Buffer | null,
    ): ClientSessionObservation;
    function observe(
      observedAt: number,
      userSession: UserSession,
      clientSession?: ClientSession,
      sidSeed: Buffer | null = null,
    ): Observation {
      const { remainingSeconds } = lifetime(observedAt, userSession, clientSession);
      Object.freeze(userSession.amr);
      Object.freeze(userSession.origin);
      const result = Object.freeze({
        userSession: Object.freeze(userSession),
        ...(clientSession ? { clientSession: Object.freeze(clientSession) } : {}),
        observedAt,
        remainingSeconds,
      }) as Observation;
      if ("clientSession" in result) sidSeeds.set(result, sidSeed);
      observations.add(result);
      owners.set(result, operation);
      return result;
    }
    function observeAccessToken(result: Awaited<ReturnType<typeof pg.verifyAccessToken>>) {
      return result
        ? {
            token: result.token,
            observation: observe(
              result.observedAt,
              userRecord(result.userSession),
              clientRecord(result.clientSession),
              result.sidSeed,
            ),
          }
        : null;
    }
    async function resolveUserSessionByDigest(tokenDigest: Buffer): Promise<SessionResolution<UserSessionObservation>> {
      const result = await read(() => pg.resolveUserSessionByDigest(db, tokenDigest));
      return result.status === "resolved"
        ? { status: "resolved", value: observe(result.observedAt, userRecord(result.value)) }
        : { status: result.status };
    }
    async function revoke(userSessionId: string, reason: SessionRevocationReason): Promise<RevocationResult> {
      const result = await read(() => pg.revokeUserSession(db, userSessionId, reason)).catch((error: unknown) => {
        if (error instanceof SessionStorageError) return null;
        throw error;
      });
      return {
        status: !result ? "unknown" : result.userSessionsTerminated ? "terminated" : "already_terminated",
      };
    }
    return {
      async createUserSession(authentication: UserSessionAuthentication) {
        const { userSessionTtlSeconds } = await read(readSessionTtls);
        const result = await read(() =>
          pg.createUserSession(db, { ...authentication, ttlSeconds: userSessionTtlSeconds }),
        );
        if (!result) throw new SessionStorageError("failed");
        return {
          bearer: result.bearer,
          observation: observe(result.record.createdAt.getTime(), userRecord(result.record)),
        };
      },
      hasClientBinding: (target: ClientSessionTarget) =>
        read(() => pg.hasClientBinding(db, { ...target, clientCode: target.clientId })),
      async findLogoutTarget(bearer: string, kind: "root" | "custom_sso") {
        const row =
          kind === "root"
            ? await read(() => pg.findRootForLogout(db, bearer))
            : await read(() => pg.findCustomSsoLogoutTarget(db, bearer));
        if (!row) return null;
        const { id, subjectIdentifier } = row;
        const sidSeed = "sidSeed" in row ? row.sidSeed : null;
        return {
          subjectIdentifier,
          clientCode: row.clientCode,
          matchesExternalSid(issuer: string, clientId: string, sid: string): boolean {
            active();
            if (!sidSeed) return false;
            const expected = Buffer.from(deriveOidcExternalSid(sidSeed, issuer, clientId));
            const candidate = Buffer.from(sid);
            return expected.length === candidate.length && timingSafeEqual(expected, candidate);
          },
          revoke: (reason: LogoutReason) => revoke(id, reason),
        };
      },
      resolveUserSession: (bearer: string) => resolveUserSessionByDigest(pg.digest(bearer)),
      resolveUserSessionByDigest,
      async reauthenticateObservedUserSession(observation: UserSessionObservation, amr: readonly string[]) {
        requireObservation(observation);
        if ("clientSession" in observation) throw new SessionObservationRequiredError();
        const result = await read(() => pg.reauthenticateUserSession(db, observation.userSession.userSessionId, amr));
        return result
          ? { status: "reauthenticated" as const, value: observe(result.observedAt, userRecord(result.record)) }
          : { status: "missing" as const };
      },
      async openClientSession(
        parent: UserSessionObservation,
        input: { clientId: string; protocol: ClientSession["protocol"] },
      ) {
        requireObservation(parent);
        if ("clientSession" in parent) throw new SessionObservationRequiredError();
        const { clientSessionTtlSeconds } = await read(readSessionTtls);
        const result = await read(() =>
          pg.openClientSession(db, {
            userSessionId: parent.userSession.userSessionId,
            clientCode: input.clientId,
            protocol: input.protocol,
            ttlSeconds: clientSessionTtlSeconds,
          }),
        );
        return result
          ? {
              status: result.kind,
              value: observe(
                result.record.authorizedAt.getTime(),
                parent.userSession,
                clientRecord(result.record),
                result.sidSeed,
              ),
            }
          : { status: "missing" as const };
      },
      async resolveClientSessionForUse(
        input: ClientSessionTarget,
      ): Promise<SessionResolution<ClientSessionObservation>> {
        const result = await read(() => pg.resolveClientSessionForUse(db, { ...input, clientCode: input.clientId }));
        if (result.status !== "resolved") return { status: result.status };
        return {
          status: "resolved",
          value: observe(
            result.observedAt,
            userRecord(result.value.userSession),
            clientRecord(result.value.clientSession),
            result.sidSeed,
          ),
        };
      },
      recordOidcIssuer: (clientSessionId: string, issuer: string) =>
        read(() => pg.recordOidcIssuer(db, clientSessionId, issuer)),
      deriveExternalSid(observation: ClientSessionObservation, issuer: string): string | null {
        requireObservation(observation);
        const sidSeed = sidSeeds.get(observation);
        return sidSeed ? deriveOidcExternalSid(sidSeed, issuer, observation.clientSession.clientId) : null;
      },
      async verifyAccessToken(input: Parameters<typeof pg.verifyAccessToken>[1]) {
        return observeAccessToken(await read(() => pg.verifyAccessToken(db, input)));
      },
      async verifyOidcAccessTokenForClient(input: Parameters<typeof pg.verifyOidcAccessTokenForClient>[1]) {
        return observeAccessToken(await read(() => pg.verifyOidcAccessTokenForClient(db, input)));
      },
      revokeOidcAccessToken: (input: Parameters<typeof pg.revokeOidcAccessToken>[1]) =>
        read(() => pg.revokeOidcAccessToken(db, input)),
      useObservation<T extends Observation>(observation: T) {
        requireObservation(observation);
        return observation;
      },
      async getIssuanceLifetime(observation: ClientSessionObservation, ttlSeconds: number, renewalSeconds?: number) {
        requireObservation(observation);
        const client = observation.clientSession;
        const lease =
          renewalSeconds === undefined
            ? client
            : { ...client, expiresAt: Math.max(client.expiresAt, observation.observedAt + renewalSeconds * 1000) };
        const { observedAt, ...rest } = lifetime(observation.observedAt, observation.userSession, lease, ttlSeconds);
        return { issuedAt: observedAt, ...rest };
      },
      async getClientTtlSeconds() {
        return (await read(readSessionTtls)).clientSessionTtlSeconds;
      },
      async revokeObservedUserSession(observation: UserSessionObservation): Promise<RevocationResult> {
        requireObservation(observation);
        if ("clientSession" in observation) throw new SessionObservationRequiredError();
        return revoke(observation.userSession.userSessionId, "account_switch");
      },
    };
  }
  return { forOperation };
}
export type SessionKernel<Operation extends object = object> = ReturnType<typeof createSessionKernel<Operation>>;
