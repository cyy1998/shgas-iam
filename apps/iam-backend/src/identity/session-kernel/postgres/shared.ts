import { createHash } from "node:crypto";
import type { Database, SqlSession } from "@backend/platform/db";
import { sql } from "drizzle-orm";

export type SessionDb = Database | SqlSession;

export function inTransaction<T>(db: SessionDb, work: (tx: SqlSession) => Promise<T>): Promise<T> {
  return "$client" in db ? db.transaction(work) : work(db);
}

export function digest(value: string) {
  return createHash("sha256").update(value).digest();
}

export function deadline(ttlSeconds: number) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0) throw new RangeError("Invalid lifetime");
  return sql`now() + make_interval(secs => ${ttlSeconds})`;
}

export type GrantLifetime =
  | { ttlSeconds: number; lifetime?: never }
  | { lifetime: { issuedAt: number; expiresAt: number }; ttlSeconds?: never };

export function grantTimes(input: GrantLifetime) {
  if (!input.lifetime) return { issuedAt: sql`now()`, expiresAt: deadline(input.ttlSeconds) };
  const { issuedAt, expiresAt } = input.lifetime;
  if (!(expiresAt > issuedAt)) throw new RangeError("Invalid lifetime");
  return {
    issuedAt: new Date(issuedAt),
    expiresAt: sql`${new Date(expiresAt).toISOString()}::timestamptz`,
  };
}
