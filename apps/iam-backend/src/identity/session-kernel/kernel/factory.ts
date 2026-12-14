import type { DbClient } from "@backend/platform/db";
import { z } from "zod";
import * as pg from "../postgres";
import {
  type ClientSession,
  captureIdentity,
  clientRecord,
  type RevocationResult,
  SessionObservationRequiredError,
  type SessionResolution,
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
function lifetime(user: UserSession, client?: ClientSession, ttlSeconds = Infinity) {
  const observedAt = Date.now();
  const expiresAt = Math.min(user.expiresAt, client?.expiresAt ?? Infinity, observedAt + ttlSeconds * 1000);
  return { observedAt, expiresAt, remainingSeconds: Math.max(0, Math.floor((expiresAt - observedAt) / 1000)) };
}
export function createSessionKernel<Operation extends object>(options: SessionKernelOptions<Operation>) {
  const { readSessionTtls } = options;
  const observations = new WeakSet<Observation>();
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
    function observe(userSession: UserSession, clientSession?: undefined, created?: boolean): UserSessionObservation;
    function observe(userSession: UserSession, clientSession: ClientSession): ClientSessionObservation;
    function observe(userSession: UserSession, clientSession?: ClientSession, created = false): Observation {
      const { observedAt, remainingSeconds } = lifetime(userSession, clientSession);
      Object.freeze(userSession.amr);
      Object.freeze(userSession.origin);
      const result = Object.freeze({
        userSession: Object.freeze(userSession),
        ...(clientSession ? { clientSession: Object.freeze(clientSession) } : {}),
        observedAt,
        remainingSeconds: created
          ? Math.floor((userSession.expiresAt - userSession.createdAt) / 1000)
          : remainingSeconds,
      }) as Observation;
      observations.add(result);
      owners.set(result, operation);
      return result;
    }
    async function revoke(target: RevocationResult["target"]): Promise<RevocationResult> {
      const result = await read(() => pg.revokeUserSession(db, target.id)).catch((error: unknown) => {
        if (error instanceof SessionStorageError) return null;
        throw error;
      });
      return {
        target,
        status: !result ? "unknown" : result.userSessionsTerminated ? "terminated" : "already_terminated",
      };
    }
    async function resolveUser(
      work: () => ReturnType<typeof pg.resolveUserSessionByBearer>,
    ): Promise<SessionResolution<UserSessionObservation>> {
      const result = await read(work);
      return result.status === "resolved"
        ? { status: "resolved", value: observe(userRecord(result.value)) }
        : { status: result.status };
    }
    return {
      async createUserSession(authentication: UserSessionAuthentication) {
        const { userSessionTtlSeconds } = await read(readSessionTtls);
        const result = await read(() =>
          pg.createUserSession(db, { ...authentication, ttlSeconds: userSessionTtlSeconds }),
        );
        if (!result) throw new SessionStorageError("failed");
        return { bearer: result.bearer, observation: observe(userRecord(result.record), undefined, true) };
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
        return {
          subjectIdentifier,
          clientCode: row.clientCode,
          revoke: () => revoke({ kind: "userSession", id, instance: id, userSessionId: id, subjectIdentifier }),
        };
      },
      resolveUserSession: (bearer: string) => resolveUser(() => pg.resolveUserSessionByBearer(db, bearer)),
      resolveUserSessionById: (id: string) => resolveUser(() => pg.resolveUserSessionById(db, z.uuid().parse(id))),
      async reauthenticateObservedUserSession(observation: UserSessionObservation, amr: readonly string[]) {
        requireObservation(observation);
        if ("clientSession" in observation) throw new SessionObservationRequiredError();
        const result = await read(() => pg.reauthenticateUserSession(db, observation.userSession.userSessionId, amr));
        return result
          ? { status: "reauthenticated" as const, value: observe(userRecord(result)) }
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
          ? { status: result.kind, value: observe(parent.userSession, clientRecord(result.record)) }
          : { status: "missing" as const };
      },
      async resolveClientSessionForUse(
        input: ClientSessionTarget,
      ): Promise<SessionResolution<ClientSessionObservation>> {
        const result = await read(() => pg.resolveClientSessionForUse(db, { ...input, clientCode: input.clientId }));
        return result
          ? { status: "resolved", value: observe(userRecord(result.userSession), clientRecord(result.clientSession)) }
          : { status: "missing" };
      },
      async verifyAccessToken(input: Parameters<typeof pg.verifyAccessToken>[1]) {
        const result = await read(() => pg.verifyAccessToken(db, input));
        return result
          ? {
              token: result.token,
              observation: observe(userRecord(result.userSession), clientRecord(result.clientSession)),
            }
          : null;
      },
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
            : { ...client, expiresAt: Math.max(client.expiresAt, Date.now() + renewalSeconds * 1000) };
        const { observedAt, ...rest } = lifetime(observation.userSession, lease, ttlSeconds);
        return { issuedAt: observedAt, ...rest };
      },
      async getClientTtlSeconds() {
        return (await read(readSessionTtls)).clientSessionTtlSeconds;
      },
      async revokeObservedUserSession(observation: UserSessionObservation): Promise<RevocationResult> {
        requireObservation(observation);
        if ("clientSession" in observation) throw new SessionObservationRequiredError();
        return revoke(captureIdentity(observation.userSession));
      },
    };
  }
  return { forOperation };
}
export type SessionKernel<Operation extends object = object> = ReturnType<typeof createSessionKernel<Operation>>;
