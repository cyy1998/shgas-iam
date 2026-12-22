import {
  accessTokens,
  authorizationCodes,
  clientSessions,
  loginFailureEvents,
  loginRestrictions,
  oidcClientSessionIssuers,
  protocolTransientStates,
  refreshTokenFamilies,
  refreshTokens,
  userSessions,
} from "@backend/platform/db/schema/public";
import { type SQL, sql } from "drizzle-orm";
import { inTransaction, type SessionDb } from "./shared";

// Children first. A cascade must not bypass the batch limit or disappear from the per-table totals.
const sessionStorage = {
  access_token: sql`${accessTokens.expiresAt} < now()`,
  authorization_code: sql`${authorizationCodes.expiresAt} < now()`,
  protocol_transient_state: sql`${protocolTransientStates.expiresAt} < now()`,
  refresh_token: sql`${refreshTokens.expiresAt} < now()`,
  refresh_token_family: sql`${refreshTokenFamilies.replayRetentionExpiresAt} < now()`,
  oidc_client_session_issuer: sql`EXISTS (SELECT 1 FROM ${clientSessions}
    WHERE ${clientSessions.id} = ${oidcClientSessionIssuers.clientSessionId} AND ${clientSessions.expiresAt} < now())`,
  oidc_backchannel_logout_delivery: sql`status IN ('delivered', 'failed') AND created_at <= now() - interval '7 days'`,
  client_session: sql`${clientSessions.expiresAt} < now()`,
  user_session: sql`${userSessions.expiresAt} < now()`,
};
const expirable = {
  ...sessionStorage,
  login_failure_event: sql`${loginFailureEvents.expiresAt} < now()`,
  login_restriction: sql`${loginRestrictions.restrictedUntil} < now()`,
};
const noChildren: Record<string, SQL> = {
  refresh_token_family: sql`AND NOT EXISTS (SELECT 1 FROM ${refreshTokens} WHERE family_id = ${refreshTokenFamilies.id})
    AND NOT EXISTS (SELECT 1 FROM ${accessTokens} WHERE refresh_family_id = ${refreshTokenFamilies.id})`,
  client_session: sql`AND NOT EXISTS (SELECT 1 FROM ${oidcClientSessionIssuers} WHERE client_session_id = ${clientSessions.id})
    AND NOT EXISTS (SELECT 1 FROM ${refreshTokenFamilies} WHERE client_session_id = ${clientSessions.id})
    AND NOT EXISTS (SELECT 1 FROM ${accessTokens} WHERE client_session_id = ${clientSessions.id})
    AND NOT EXISTS (SELECT 1 FROM ${authorizationCodes} WHERE client_session_id = ${clientSessions.id})`,
  user_session: sql`AND NOT EXISTS (SELECT 1 FROM ${clientSessions} WHERE user_session_id = ${userSessions.id})`,
};

export async function cleanupExpiredSessionStorage(
  db: SessionDb,
  {
    batchSize = 5000,
    maxBatchesPerTable = 20,
    signal,
  }: { batchSize?: number; maxBatchesPerTable?: number; signal?: AbortSignal } = {},
) {
  if (![batchSize, maxBatchesPerTable].every((n) => Number.isSafeInteger(n) && n > 0))
    throw new RangeError("Invalid cleanup limit");
  const deleted: Record<string, number> = {};
  let hasMore = false;
  for (const [name, condition] of Object.entries(expirable)) {
    const table = sql.identifier(name);
    const expired = sql`FROM ${table} WHERE ${condition} ${noChildren[name]}`;
    deleted[name] = 0;
    for (let i = 0; i < maxBatchesPerTable; i++) {
      if (signal?.aborted) return { deleted, hasMore: true };
      const rows = await db.execute<Record<string, never>>(sql`DELETE FROM ${table} WHERE ctid IN
        (SELECT ctid ${expired} LIMIT ${batchSize} FOR UPDATE SKIP LOCKED)`);
      deleted[name] += rows.count;
      if (rows.count < batchSize) break;
      if (!hasMore && i + 1 === maxBatchesPerTable) {
        const remaining = await db.execute(sql`SELECT 1 ${expired} LIMIT 1`);
        hasMore = remaining.length > 0;
      }
    }
  }
  return { deleted, hasMore };
}

export async function inventorySessionsAndTokens(db: SessionDb) {
  const counts = Object.keys(sessionStorage).map(
    (name) => sql`(SELECT count(*)::int FROM ${sql.identifier(name)}) AS ${sql.identifier(name)}`,
  );
  const [row] = await db.execute<Record<string, number>>(sql`SELECT ${sql.join(counts, sql`, `)}`);
  if (!row) throw new Error("Missing inventory");
  return row;
}

// Releasing a temporary login restriction is a separate, audited administrative action.
export function clearAllSessionsAndTokens(db: SessionDb) {
  return inTransaction(db, async (tx) => {
    const deleted: Record<string, number> = {};
    const tables = Object.keys(sessionStorage).map((name) => sql.identifier(name));
    await tx.execute(sql`LOCK TABLE ${sql.join(tables, sql`, `)} IN SHARE ROW EXCLUSIVE MODE`);
    for (const name of Object.keys(sessionStorage)) {
      deleted[name] = (await tx.execute<Record<string, never>>(sql`DELETE FROM ${sql.identifier(name)}`)).count;
    }
    return deleted;
  });
}
