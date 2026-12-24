import { timingSafeEqual } from "node:crypto";
import type { DbClient, SqlSession } from "@backend/platform/db";
import * as pg from "../postgres";
import { inTransaction } from "../postgres/shared";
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
  SubjectAccessDisabledError,
  type UserSession,
  type UserSessionAuthentication,
  userRecord,
} from "./model";
import type {
  AuthenticatedClient,
  AuthenticatedRoot,
  ClientSessionObservation,
  Observation,
  UserSessionObservation,
  VerifiedSubject,
} from "./observations";

export interface SessionKernelOptions {
  db: DbClient;
  readSessionTtls: () => Promise<{ userSessionTtlSeconds: number; clientSessionTtlSeconds: number }>;
}

export type UserSessionBinding = (userSessionId: string, tx: SqlSession) => Promise<void>;

export type ClientSessionTarget = { userSessionId: string; clientSessionId: string; clientId: string };

function lifetime(observedAt: number, user: UserSession, client?: ClientSession, ttlSeconds = Infinity) {
  const expiresAt = Math.min(user.expiresAt, client?.expiresAt ?? Infinity, observedAt + ttlSeconds * 1000);
  return { observedAt, expiresAt, remainingSeconds: Math.max(0, Math.floor((expiresAt - observedAt) / 1000)) };
}

export function createSessionKernel(options: SessionKernelOptions) {
  const { readSessionTtls } = options;
  async function run<T>(work: (sessions: SessionScope) => Promise<T>, db: pg.SessionDb = options.db): Promise<T> {
    let open = true;
    const sessions = createScope(db, readSessionTtls, () => {
      if (!open) throw new SessionObservationRequiredError();
    });
    try {
      return await work(sessions);
    } finally {
      open = false;
    }
  }
  return { run };
}

export type SessionKernel = ReturnType<typeof createSessionKernel>;
export type SessionScope = ReturnType<typeof createScope>;

function createScope(db: pg.SessionDb, readSessionTtls: SessionKernelOptions["readSessionTtls"], active: () => void) {
  const observations = new WeakMap<Observation, Buffer | null>();
  let subject: VerifiedSubject | undefined;
  async function read<T>(work: () => Promise<T>) {
    active();
    const result = await work().catch((cause: unknown) => {
      throw new SessionStorageError("failed", { cause });
    });
    active();
    return result;
  }
  async function writeUserSession<T extends { record: { userSessionId: string } } | null>(
    write: (source: pg.SessionDb) => Promise<T>,
    bind?: UserSessionBinding,
  ): Promise<T> {
    if (!bind) return read(() => write(db));
    return inTransaction(db, async (tx) => {
      const result = await read(() => write(tx));
      if (result) await bind(result.record.userSessionId, tx);
      return result;
    });
  }
  function requireObservation(observation: Observation) {
    active();
    const sidSeed = observations.get(observation);
    if (sidSeed === undefined) throw new SessionObservationRequiredError();
    return sidSeed;
  }
  function authenticate<T extends Observation>(observation: T): T & { readonly subject: VerifiedSubject } {
    const sidSeed = requireObservation(observation);
    const { subjectIdentifier, userId, accessVersion } = observation.userSession;
    if (
      subject &&
      (subject.subjectIdentifier !== subjectIdentifier ||
        subject.userId !== userId ||
        subject.accessVersion !== accessVersion)
    )
      throw new SubjectAccessDisabledError("identity_mismatch");
    subject ??= Object.freeze({ subjectIdentifier, userId, accessVersion }) as VerifiedSubject;
    const authenticated = { ...observation, subject };
    Object.freeze(authenticated);
    observations.set(authenticated, sidSeed);
    return authenticated;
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
    observations.set(result, sidSeed);
    return result;
  }
  function observeAccessToken(result: Awaited<ReturnType<typeof pg.verifyAccessToken>>) {
    return result
      ? {
          token: result.token,
          observation: authenticate(
            observe(
              result.observedAt,
              userRecord(result.userSession),
              clientRecord(result.clientSession),
              result.sidSeed,
            ),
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
  async function resolveClientSessionForUse(
    input: ClientSessionTarget,
    source: pg.SessionDb = db,
  ): Promise<SessionResolution<ClientSessionObservation>> {
    const result = await read(() => pg.resolveClientSessionForUse(source, { ...input, clientCode: input.clientId }));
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
    async createUserSession(authentication: UserSessionAuthentication, bind?: UserSessionBinding) {
      const { userSessionTtlSeconds } = await read(readSessionTtls);
      const result = await writeUserSession(
        (source) => pg.createUserSession(source, { ...authentication, ttlSeconds: userSessionTtlSeconds }),
        bind,
      );
      if (!result) throw new SubjectAccessDisabledError();
      return {
        bearer: result.bearer,
        observation: observe(result.record.createdAt.getTime(), userRecord(result.record)),
      };
    },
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
    async reauthenticateObservedUserSession(
      observation: UserSessionObservation,
      amr: readonly string[],
      bind?: UserSessionBinding,
    ) {
      requireObservation(observation);
      if ("clientSession" in observation) throw new SessionObservationRequiredError();
      const result = await writeUserSession(
        (source) => pg.reauthenticateUserSession(source, observation.userSession.userSessionId, amr),
        bind,
      );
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
    resolveClientSessionForUse,
    async authenticateRoot(token: string | Buffer): Promise<SessionResolution<AuthenticatedRoot>> {
      const result = await resolveUserSessionByDigest(typeof token === "string" ? pg.digest(token) : token);
      return result.status === "resolved" ? { status: "resolved", value: authenticate(result.value) } : result;
    },
    async authenticateClient(
      target: ClientSessionTarget,
      tx?: pg.SessionDb,
    ): Promise<SessionResolution<AuthenticatedClient>> {
      const result = await resolveClientSessionForUse(target, tx);
      return result.status === "resolved" ? { status: "resolved", value: authenticate(result.value) } : result;
    },
    subjectIdentifier(candidate: VerifiedSubject) {
      active();
      if (!subject || candidate !== subject) throw new SessionObservationRequiredError();
      return subject.subjectIdentifier;
    },
    recordOidcIssuer: (clientSessionId: string, issuer: string, tx: pg.SessionDb = db) =>
      read(() => pg.recordOidcIssuer(tx, clientSessionId, issuer)),
    deriveExternalSid(observation: ClientSessionObservation, issuer: string): string | null {
      const sidSeed = requireObservation(observation);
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
