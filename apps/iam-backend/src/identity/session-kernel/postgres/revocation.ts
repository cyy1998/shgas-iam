import { clientSessions, refreshTokenFamilies as family, userSessions } from "@backend/platform/db/schema/public";
import { and, eq, gt, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { SessionDb } from "./shared";

async function revokeRoots(
  db: SessionDb,
  where: SQL,
  reason?: string,
  includeChildren?: { userId: number; userSessionId: string },
) {
  const extra = includeChildren
    ? sql`OR (user_id = ${includeChildren.userId} AND user_session_id = ${includeChildren.userSessionId})`
    : sql``;
  const [result] = await db.execute<{ userSessionsTerminated: number; clientSessionsTerminated: number }>(sql`
    WITH roots AS (
      UPDATE ${userSessions} SET revoked_at = now(), revoked_reason = ${reason ?? null}
      WHERE ${where} AND revoked_at IS NULL AND expires_at > now()
      RETURNING id
    ), children AS (
      UPDATE ${clientSessions} SET revoked_at = now()
      WHERE (user_session_id IN (SELECT id FROM roots) ${extra}) AND revoked_at IS NULL AND expires_at > now()
      RETURNING id
    )
    SELECT (SELECT count(*)::int FROM roots) AS "userSessionsTerminated",
      (SELECT count(*)::int FROM children) AS "clientSessionsTerminated"
  `);
  if (!result) throw new Error("Missing session termination counts");
  return result;
}

export function revokeUserSession(db: SessionDb, userSessionId: string, reason?: string) {
  return revokeRoots(db, eq(userSessions.id, userSessionId), reason);
}

export function revokeUserSessionsExcept(
  db: SessionDb,
  userId: number,
  excludeUserSessionId?: string,
  reason?: string,
  options?: { revokeExcludedChildren: boolean },
) {
  const user = eq(userSessions.userId, userId);
  return revokeRoots(
    db,
    excludeUserSessionId === undefined ? user : sql`${user} AND ${ne(userSessions.id, excludeUserSessionId)}`,
    reason,
    options?.revokeExcludedChildren && excludeUserSessionId
      ? { userId, userSessionId: excludeUserSessionId }
      : undefined,
  );
}

async function revokeClients(db: SessionDb, where: SQL) {
  const rows = await db
    .update(clientSessions)
    .set({ revokedAt: sql`now()` })
    .where(and(where, isNull(clientSessions.revokedAt), gt(clientSessions.expiresAt, sql`now()`)));
  return { clientSessionsTerminated: rows.count };
}

export function revokeClientSession(db: SessionDb, clientSessionId: string) {
  return revokeClients(db, eq(clientSessions.id, clientSessionId));
}

export function revokeClientSessionsByClientCode(db: SessionDb, clientCode: string) {
  return revokeClients(db, eq(clientSessions.clientCode, clientCode));
}

export const noGrace = { graceUntil: null, graceFingerprint: null, graceSealedPayload: null };

export async function revokeFamily(db: SessionDb, familyId: string) {
  const result = await db
    .update(family)
    .set({ status: "revoked", revokedAt: sql`now()`, ...noGrace })
    .where(and(eq(family.id, familyId), isNull(family.revokedAt)));
  return result.count === 1;
}
