import { randomBytes, randomUUID } from "node:crypto";
import type { SqlSession } from "@backend/platform/db";
import {
  clientSessions as cs,
  oidcClientSessionIssuers as issuers,
  users as u,
  userSessions as us,
} from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { and, count, desc, eq, gt, isNull, type SQL, sql } from "drizzle-orm";
import { normalizeSessionOrigin, type SessionOrigin } from "../state/model";
import { deadline, digest, inTransaction, type SessionDb } from "./shared";

export type ClientBinding = Pick<typeof cs.$inferSelect, "userSessionId" | "clientCode"> & { clientSessionId: string };
export type Protocol = typeof cs.$inferSelect.protocol;

const enabled = and(eq(u.isDelete, false), eq(u.status, UserStatus.Enable));
const liveRoot = and(isNull(us.revokedAt), gt(us.expiresAt, sql`now()`));
const liveClient = and(isNull(cs.revokedAt), gt(cs.expiresAt, sql`now()`));
const validRoot = and(liveRoot, enabled, eq(u.accessVersion, us.accessVersion));
export const liveBinding = and(liveRoot, liveClient, eq(cs.userId, us.userId));
export const validClient = and(validRoot, liveClient, eq(cs.userId, us.userId));

const rootFields = {
  userSessionId: us.id,
  userId: us.userId,
  accessVersion: us.accessVersion,
  authTime: us.authTime,
  amr: us.amr,
  originIp: us.originIp,
  originUserAgent: us.originUserAgent,
  createdAt: us.createdAt,
  expiresAt: us.expiresAt,
};
const clientFields = {
  clientSessionId: cs.id,
  userSessionId: cs.userSessionId,
  userId: cs.userId,
  clientCode: cs.clientCode,
  protocol: cs.protocol,
  authorizedAt: cs.authorizedAt,
  createdAt: cs.createdAt,
  expiresAt: cs.expiresAt,
};

type ClientRow = Omit<typeof cs.$inferSelect, "id" | "revokedAt"> & { clientSessionId: string };
export function clientRecord(row: ClientRow, subjectIdentifier: string) {
  return { kind: "clientSession" as const, ...row, subjectIdentifier };
}

export function rootRecord<T extends { originIp: string | null; originUserAgent: string | null }>(
  row: T,
  subjectIdentifier: string,
) {
  const { originIp, originUserAgent, ...fields } = row;
  return {
    kind: "userSession" as const,
    ...fields,
    subjectIdentifier,
    origin: normalizeSessionOrigin({ ip: originIp, userAgent: originUserAgent }),
  };
}

export function createUserSession(
  db: SessionDb,
  input: {
    userId: number;
    accessVersion?: number;
    amr: readonly string[];
    origin?: SessionOrigin;
    ttlSeconds: number;
  },
) {
  return inTransaction(db, async (tx) => {
    const [user] = await tx
      .select({ subjectIdentifier: u.subjectIdentifier, accessVersion: u.accessVersion })
      .from(u)
      .where(and(eq(u.id, input.userId), enabled))
      .for("share");
    if (!user || (input.accessVersion !== undefined && input.accessVersion !== user.accessVersion)) return null;
    const bearer = `us_${randomBytes(32).toString("base64url")}`;
    const origin = normalizeSessionOrigin(input.origin);
    const [row] = await tx
      .insert(us)
      .values({
        id: randomUUID(),
        tokenDigest: digest(bearer),
        sidSeed: randomBytes(32),
        userId: input.userId,
        accessVersion: user.accessVersion,
        authTime: sql`now()`,
        amr: [...input.amr],
        originIp: origin?.ip,
        originUserAgent: origin?.userAgent,
        expiresAt: deadline(input.ttlSeconds),
      })
      .returning(rootFields);
    if (!row) throw new Error("User session insert returned no record");
    return { bearer, record: rootRecord(row, user.subjectIdentifier) };
  });
}

const observedAt = sql<number>`floor(extract(epoch from now()) * 1000)::float8`;
type RootStatus = "terminated" | "expired" | "user_disabled" | "version_stale" | "resolved";
const rootStatus = sql<RootStatus>`case
      when ${us.revokedAt} is not null then 'terminated'
      when ${us.expiresAt} <= now() then 'expired'
      when not (${enabled}) then 'user_disabled'
      when ${us.accessVersion} <> ${u.accessVersion} then 'version_stale'
      else 'resolved' end`;

async function resolveUserSession(db: SessionDb, where: SQL) {
  const [row] = await db
    .select({ root: rootFields, subjectIdentifier: u.subjectIdentifier, observedAt, status: rootStatus })
    .from(us)
    .innerJoin(u, eq(u.id, us.userId))
    .where(where);
  if (!row) return { status: "missing" } as const;
  if (row.status !== "resolved") return { status: row.status };
  return { status: row.status, observedAt: row.observedAt, value: rootRecord(row.root, row.subjectIdentifier) };
}

export function resolveUserSessionByBearer(db: SessionDb, bearer: string) {
  return resolveUserSessionByDigest(db, digest(bearer));
}

export function resolveUserSessionByDigest(db: SessionDb, tokenDigest: Buffer) {
  return resolveUserSession(db, eq(us.tokenDigest, tokenDigest));
}

export async function findRootForLogout(db: SessionDb, bearer: string) {
  const [row] = await db
    .select({ id: us.id, subjectIdentifier: u.subjectIdentifier, sidSeed: us.sidSeed })
    .from(us)
    .innerJoin(u, eq(us.userId, u.id))
    .where(and(liveRoot, eq(us.tokenDigest, digest(bearer))));
  return row ? { ...row, clientCode: undefined } : null;
}
export async function hasClientBinding(db: SessionDb, input: ClientBinding) {
  const [row] = await db.select({ id: cs.id }).from(cs).where(clientMatch(input));
  return Boolean(row);
}

export function resolveUserSessionById(db: SessionDb, userSessionId: string) {
  return resolveUserSession(db, eq(us.id, userSessionId));
}

// Separate lock statements keep the order independent of the planner's join strategy.
async function lockRoot(tx: SqlSession, id: string, mode: "share" | "update" = "share") {
  const [user] = await tx
    .select({ subjectIdentifier: u.subjectIdentifier, accessVersion: u.accessVersion, userId: u.id })
    .from(u)
    .innerJoin(us, eq(us.userId, u.id))
    .where(and(eq(us.id, id), enabled))
    .for("share", { of: u });
  if (!user) return null;
  const [root] = await tx
    .select({ userId: us.userId, sidSeed: us.sidSeed })
    .from(us)
    .where(and(eq(us.id, id), eq(us.userId, user.userId), eq(us.accessVersion, user.accessVersion), liveRoot))
    .for(mode);
  return root ? { ...root, subjectIdentifier: user.subjectIdentifier } : null;
}

export function reauthenticateUserSession(db: SessionDb, userSessionId: string, amr: readonly string[]) {
  return inTransaction(db, async (tx) => {
    const root = await lockRoot(tx, userSessionId, "update");
    if (!root) return null;
    const [row] = await tx
      .update(us)
      .set({ amr: [...amr], authTime: sql`greatest(now(), ${us.authTime} + interval '1 millisecond')` })
      .where(eq(us.id, userSessionId))
      .returning({ record: rootFields, observedAt });
    return row ? { record: rootRecord(row.record, root.subjectIdentifier), observedAt: row.observedAt } : null;
  });
}

export function clientDeadline(clientSessionId: string, ttlSeconds: number) {
  return sql`least(${deadline(ttlSeconds)},(select ${cs.expiresAt} from ${cs} where ${cs.id}=${clientSessionId}))`;
}

function lease(userSessionId: string, ttlSeconds: number) {
  // Keep the database's sub-millisecond precision at both ends of the lease.
  const parent = sql`(select ${us.expiresAt} from ${us} where ${us.id}=${userSessionId})`;
  const requested = deadline(ttlSeconds);
  return {
    initial: sql`least(${parent},${requested})`,
    extended: sql`least(${parent},greatest(${cs.expiresAt},${requested}))`,
  };
}

export function openClientSession(
  db: SessionDb,
  input: { userSessionId: string; clientCode: string; protocol: Protocol; ttlSeconds: number },
) {
  const { userSessionId, clientCode, protocol, ttlSeconds } = input;
  const slot = and(eq(cs.userSessionId, userSessionId), eq(cs.clientCode, clientCode), isNull(cs.revokedAt));
  const expiry = lease(userSessionId, ttlSeconds);
  return inTransaction(db, async (tx) => {
    const root = await lockRoot(tx, userSessionId);
    if (!root) return null;
    for (;;) {
      const [current] = await tx
        .select({ id: cs.id, live: sql<boolean>`${cs.expiresAt} > now()` })
        .from(cs)
        .where(slot)
        .for("update");
      if (current?.live) {
        const [row] = await tx
          .update(cs)
          .set({ authorizedAt: sql`now()`, protocol, expiresAt: expiry.extended })
          .where(eq(cs.id, current.id))
          .returning(clientFields);
        if (!row) throw new Error("Locked client session disappeared");
        return { kind: "reused" as const, sidSeed: root.sidSeed, record: clientRecord(row, root.subjectIdentifier) };
      }
      if (current) await tx.update(cs).set({ revokedAt: cs.expiresAt }).where(eq(cs.id, current.id));
      // A missing slot cannot be locked. A concurrent insert wins the unique index, then we lock its row.
      const [row] = await tx
        .insert(cs)
        .values({
          id: randomUUID(),
          userSessionId,
          userId: root.userId,
          clientCode,
          protocol,
          expiresAt: expiry.initial,
        })
        .onConflictDoNothing()
        .returning(clientFields);
      if (row)
        return { kind: "created" as const, sidSeed: root.sidSeed, record: clientRecord(row, root.subjectIdentifier) };
    }
  });
}

export async function recordOidcIssuer(db: SessionDb, clientSessionId: string, issuer: string) {
  await db
    .insert(issuers)
    .values({ clientSessionId, issuer, createdAt: sql`now()`, lastIssuedAt: sql`now()` })
    .onConflictDoUpdate({
      target: [issuers.clientSessionId, issuers.issuer],
      set: { lastIssuedAt: sql`excluded.last_issued_at` },
    });
}

function clientMatch(input: ClientBinding) {
  return and(
    eq(cs.id, input.clientSessionId),
    eq(cs.userSessionId, input.userSessionId),
    eq(cs.clientCode, input.clientCode),
  );
}

export const sessionFields = {
  observedAt,
  sidSeed: us.sidSeed,
  userSession: rootFields,
  clientSession: clientFields,
  subjectIdentifier: u.subjectIdentifier,
};

export async function resolveClientSessionForUse(db: SessionDb, input: ClientBinding) {
  const [row] = await db
    .select({
      ...sessionFields,
      status: sql<RootStatus | "mismatch">`case
        when not (${clientMatch(input)}) or ${cs.userId} <> ${us.userId} then 'mismatch'
        when ${cs.revokedAt} is not null then 'terminated'
        when ${cs.expiresAt} <= now() then 'expired'
        else ${rootStatus} end`,
    })
    .from(cs)
    .innerJoin(us, eq(us.id, cs.userSessionId))
    .innerJoin(u, eq(u.id, us.userId))
    .where(eq(cs.id, input.clientSessionId));
  if (!row) return { status: "missing" } as const;
  if (row.status !== "resolved") return { status: row.status };
  return {
    status: row.status,
    observedAt: row.observedAt,
    sidSeed: row.sidSeed,
    value: {
      userSession: rootRecord(row.userSession, row.subjectIdentifier),
      clientSession: clientRecord(row.clientSession, row.subjectIdentifier),
    },
  };
}

export async function lockClient(tx: SqlSession, input: ClientBinding, mode: "update" | "share") {
  const root = await lockRoot(tx, input.userSessionId);
  if (!root) return null;
  const [client] = await tx
    .select(clientFields)
    .from(cs)
    .where(
      and(
        clientMatch(input),
        eq(cs.userId, root.userId),
        isNull(cs.revokedAt),
        gt(cs.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .for(mode);
  return client ? { subjectIdentifier: root.subjectIdentifier, client } : null;
}

export async function extendLockedClient(tx: SqlSession, client: ClientRow, ttlSeconds: number) {
  const { extended } = lease(client.userSessionId, ttlSeconds);
  const [updated] = await tx
    .update(cs)
    .set({ expiresAt: extended })
    .where(and(eq(cs.id, client.clientSessionId), gt(extended, cs.expiresAt)))
    .returning(clientFields);
  return updated ?? client;
}

export function renewClientSession(db: SessionDb, input: ClientBinding & { ttlSeconds: number }) {
  return inTransaction(db, async (tx) => {
    const locked = await lockClient(tx, input, "update");
    return locked
      ? clientRecord(await extendLockedClient(tx, locked.client, input.ttlSeconds), locked.subjectIdentifier)
      : null;
  });
}

export async function listSessions(
  db: SessionDb,
  input: {
    kind: "userSession" | "clientSession";
    userId?: number;
    subjectIdentifier?: string;
    userSessionId?: string;
    offset: number;
    limit: number;
  },
) {
  const where = and(
    input.userId === undefined ? undefined : eq(us.userId, input.userId),
    input.subjectIdentifier === undefined ? undefined : eq(u.subjectIdentifier, input.subjectIdentifier),
    input.userSessionId === undefined ? undefined : eq(us.id, input.userSessionId),
  );
  const account = {
    userId: us.userId,
    subjectIdentifier: u.subjectIdentifier,
    username: u.username,
    name: u.name,
    status: u.status,
    isDelete: u.isDelete,
  };
  const visible = db.$with("visible");
  const rows =
    input.kind === "userSession"
      ? visible.as(
          db
            .select({ id: us.id, expiresAt: us.expiresAt, ...account })
            .from(us)
            .innerJoin(u, eq(us.userId, u.id))
            .where(and(where, validRoot)),
        )
      : visible.as(
          db
            .select({ id: cs.id, expiresAt: cs.expiresAt, ...account })
            .from(cs)
            .innerJoin(us, eq(cs.userSessionId, us.id))
            .innerJoin(u, eq(us.userId, u.id))
            .where(and(where, validClient)),
        );
  const totals = db
    .select({ total: count().as("total") })
    .from(rows)
    .as("totals");
  const page = db
    .select()
    .from(rows)
    .orderBy(desc(rows.expiresAt), desc(rows.id))
    .offset(input.offset)
    .limit(input.limit)
    .as("page");
  const fields = {
    total: totals.total,
    user: {
      id: page.userId,
      subjectIdentifier: page.subjectIdentifier,
      username: page.username,
      name: page.name,
      status: page.status,
      isDelete: page.isDelete,
    },
  };
  const order = [desc(page.expiresAt), desc(page.id)];
  if (input.kind === "userSession") {
    const result = await db
      .with(rows)
      .select({ ...fields, record: rootFields })
      .from(totals)
      .leftJoin(page, sql`true`)
      .leftJoin(us, eq(us.id, page.id))
      .orderBy(...order);
    return {
      total: result[0]?.total ?? 0,
      records: result.flatMap(({ record, user }) =>
        record && user ? [{ ...rootRecord(record, user.subjectIdentifier), user }] : [],
      ),
    };
  }
  const result = await db
    .with(rows)
    .select({ ...fields, record: clientFields })
    .from(totals)
    .leftJoin(page, sql`true`)
    .leftJoin(cs, eq(cs.id, page.id))
    .orderBy(...order);
  return {
    total: result[0]?.total ?? 0,
    records: result.flatMap(({ record, user }) =>
      record && user ? [{ ...clientRecord(record, user.subjectIdentifier), user }] : [],
    ),
  };
}
