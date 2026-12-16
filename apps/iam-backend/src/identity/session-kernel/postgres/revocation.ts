import { randomUUID } from "node:crypto";
import type { SqlSession } from "@backend/platform/db";
import {
  clientSessions,
  clients,
  oidcBackchannelLogoutDeliveries as deliveries,
  refreshTokenFamilies as family,
  oidcClientSessionIssuers as issuers,
  userSessions,
  users,
} from "@backend/platform/db/schema/public";
import { and, eq, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { SessionRevocationReason } from "../kernel/model";
import { deriveOidcExternalSid } from "../sid";
import { inTransaction, type SessionDb } from "./shared";

function lockedIds(table: typeof userSessions | typeof clientSessions, where: SQL) {
  return sql`SELECT id FROM ${table}
    WHERE (${where}) AND revoked_at IS NULL AND expires_at > now()
    ORDER BY id FOR NO KEY UPDATE`;
}

const enqueueBatchSize = 1000;

async function enqueueLogout(tx: SqlSession, ids: string[], triggerReason: SessionRevocationReason) {
  const bindings = await tx
    .select({
      issuer: issuers.issuer,
      clientCode: clientSessions.clientCode,
      sidSeed: userSessions.sidSeed,
      subjectIdentifier: users.subjectIdentifier,
      uri: sql<string>`btrim(${clients.ssoConfig}->>'backchannelLogoutUri')`,
    })
    .from(issuers)
    .innerJoin(clientSessions, eq(issuers.clientSessionId, clientSessions.id))
    .innerJoin(userSessions, eq(clientSessions.userSessionId, userSessions.id))
    .innerJoin(users, eq(userSessions.userId, users.id))
    .innerJoin(clients, eq(clientSessions.clientCode, clients.clientCode))
    .where(
      and(
        sql`${issuers.clientSessionId} = ANY(${sql.param(ids)}::uuid[])`,
        sql`nullif(btrim(${clients.ssoConfig}->>'backchannelLogoutUri'), '') IS NOT NULL`,
        sql`(${clients.ssoConfig}->>'backchannelLogoutSessionRequired' IS DISTINCT FROM 'true' OR ${userSessions.sidSeed} IS NOT NULL)`,
      ),
    );

  if (bindings.length === 0) return 0;
  const rows = bindings.map(({ issuer, clientCode, sidSeed, subjectIdentifier, uri }) => ({
    id: randomUUID(),
    clientCode,
    issuer,
    subjectIdentifier,
    sid: sidSeed ? deriveOidcExternalSid(sidSeed, issuer, clientCode) : null,
    backchannelLogoutUri: uri,
    triggerReason,
    status: "pending" as const,
    attempts: 0,
    maxAttempts: 6,
    createdAt: sql`now()`,
    nextAttemptAt: sql`now()`,
  }));
  for (let i = 0; i < rows.length; i += enqueueBatchSize)
    await tx.insert(deliveries).values(rows.slice(i, i + enqueueBatchSize));
  return rows.length;
}

async function revokeClients(tx: SqlSession, where: SQL, reason: SessionRevocationReason) {
  const rows = await tx
    .update(clientSessions)
    .set({ revokedAt: sql`greatest(clock_timestamp(), ${clientSessions.createdAt})` })
    .where(sql`${clientSessions.id} IN (${lockedIds(clientSessions, where)})`)
    .returning({ id: clientSessions.id, protocol: clientSessions.protocol });
  const ids = rows.filter((row) => row.protocol === "oidc").map((row) => row.id);
  const inserted = ids.length > 0 ? await enqueueLogout(tx, ids, reason) : 0;
  if (inserted) await tx.execute(sql`SELECT pg_notify('oidc_bcl_wakeup', '')`);
  return { clientSessionsTerminated: rows.length };
}

function revokeRoots(
  db: SessionDb,
  where: SQL,
  reason: SessionRevocationReason,
  includeChildren?: { userId: number; userSessionId: string },
) {
  return inTransaction(db, async (tx) => {
    const roots = await tx
      .update(userSessions)
      .set({ revokedAt: sql`greatest(clock_timestamp(), ${userSessions.createdAt})`, revokedReason: reason })
      .where(sql`${userSessions.id} IN (${lockedIds(userSessions, where)})`)
      .returning({ id: userSessions.id });
    const extra = includeChildren
      ? sql`OR (user_id = ${includeChildren.userId} AND user_session_id = ${includeChildren.userSessionId})`
      : sql``;
    const children = await revokeClients(
      tx,
      sql`user_session_id = ANY(${sql.param(roots.map((row) => row.id))}::uuid[]) ${extra}`,
      reason,
    );
    return { userSessionsTerminated: roots.length, ...children };
  });
}

export function revokeUserSession(
  db: SessionDb,
  userSessionId: string,
  reason: SessionRevocationReason = "admin_revoke",
) {
  return revokeRoots(db, eq(userSessions.id, userSessionId), reason);
}

export function revokeAllUserSessions(db: SessionDb, userId: number, reason: SessionRevocationReason) {
  return revokeRoots(db, eq(userSessions.userId, userId), reason);
}

export function revokeUserSessionsExcept(
  db: SessionDb,
  userId: number,
  excludeUserSessionId?: string,
  reason: SessionRevocationReason = "admin_revoke",
  options?: { revokeExcludedChildren: boolean },
) {
  if (excludeUserSessionId === undefined) return revokeAllUserSessions(db, userId, reason);
  return revokeRoots(
    db,
    sql`${eq(userSessions.userId, userId)} AND ${ne(userSessions.id, excludeUserSessionId)}`,
    reason,
    options?.revokeExcludedChildren ? { userId, userSessionId: excludeUserSessionId } : undefined,
  );
}

export function revokeClientSession(
  db: SessionDb,
  clientSessionId: string,
  reason: SessionRevocationReason = "admin_revoke",
) {
  return inTransaction(db, (tx) => revokeClients(tx, eq(clientSessions.id, clientSessionId), reason));
}

export function revokeClientSessionsByClientCode(
  db: SessionDb,
  clientCode: string,
  reason: SessionRevocationReason = "client_deleted",
) {
  return inTransaction(db, (tx) => revokeClients(tx, eq(clientSessions.clientCode, clientCode), reason));
}

export const noGrace = { graceUntil: null, graceFingerprint: null, graceSealedPayload: null };

export async function revokeFamily(db: SessionDb, familyId: string) {
  const result = await db
    .update(family)
    .set({ status: "revoked", revokedAt: sql`now()`, ...noGrace })
    .where(and(eq(family.id, familyId), isNull(family.revokedAt)));
  return result.count === 1;
}
