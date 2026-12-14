import type { SqlSession } from "@backend/platform/db";
import {
  loginFailureEvents as failures,
  loginRestrictions as restrictions,
  users,
} from "@backend/platform/db/schema/public";
import { and, count, desc, eq, gt, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import { deadline, inTransaction, type SessionDb } from "../session-kernel/postgres/shared";
import type {
  ClearLoginStateAtomicResult,
  LoginRestrictionAtomicStorePort,
  LoginRestrictionTriggerMethod,
} from "./login-restriction";

function restrictionFields(row: {
  userId: AnyPgColumn<{ data: number; notNull: true }>;
  triggerMethod: AnyPgColumn;
  restrictedUntil: AnyPgColumn;
}) {
  return {
    userId: row.userId,
    triggerMethod: sql`${row.triggerMethod}`.mapWith(
      (method: unknown): LoginRestrictionTriggerMethod =>
        method === "password" || method === "mobile" ? method : "unknown",
    ),
    restrictedUntil: sql<number>`floor(extract(epoch from ${row.restrictedUntil}) * 1000)`.mapWith(Number),
    remainingMilliseconds: sql<number>`ceil(extract(epoch from (${row.restrictedUntil}-now())) * 1000)`.mapWith(Number),
  };
}

const state = restrictionFields(restrictions);
const active = gt(restrictions.restrictedUntil, sql`now()`);

async function lockUser(tx: SqlSession, userId: number) {
  const [row] = await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
  return row;
}

async function readRestriction(db: SessionDb, userId: number) {
  const [row] = await db
    .select(state)
    .from(restrictions)
    .where(and(eq(restrictions.userId, userId), active));
  return row ?? null;
}

export async function clearLoginStateInTx(tx: SqlSession, userId: number): Promise<ClearLoginStateAtomicResult> {
  if (!(await lockUser(tx, userId))) return { changed: false, restriction: null };
  await tx.delete(failures).where(eq(failures.userId, userId));
  const [row] = await tx.delete(restrictions).where(eq(restrictions.userId, userId)).returning(state);
  const restriction = row && row.remainingMilliseconds > 0 ? row : null;
  return { changed: restriction !== null, restriction };
}

export function createPostgresLoginRestrictionStore(db: SessionDb): LoginRestrictionAtomicStorePort {
  return {
    getRestriction: (userId) => readRestriction(db, userId),
    clearLoginState: (userId) => inTransaction(db, (tx) => clearLoginStateInTx(tx, userId)),
    recordFailure: ({ userId, triggerMethod, config }) =>
      inTransaction(db, async (tx) => {
        const { failureThreshold, failureWindowSeconds, restrictionDurationSeconds } = config;
        if (!(await lockUser(tx, userId))) throw new Error("Login restriction account not found");
        await tx.insert(failures).values({ userId, expiresAt: deadline(failureWindowSeconds) });
        const failureCount = await tx.$count(
          failures,
          and(
            eq(failures.userId, userId),
            gt(failures.expiresAt, sql`now()`),
            gt(failures.occurredAt, sql`now()-make_interval(secs => ${failureWindowSeconds})`),
          ),
        );
        const existing = await readRestriction(tx, userId);
        if (failureCount < failureThreshold || existing)
          return { failureCount, newlyRestricted: false, restriction: existing };
        const restrictedUntil = deadline(restrictionDurationSeconds);
        const [restriction] = await tx
          .insert(restrictions)
          .values({ userId, triggerMethod, restrictedUntil })
          .onConflictDoUpdate({
            target: restrictions.userId,
            set: { triggerMethod, restrictedUntil, updatedAt: sql`now()` },
          })
          .returning(state);
        if (!restriction) throw new Error("Restriction insert returned no record");
        return { failureCount, newlyRestricted: true, restriction };
      }),
    async listRestrictions({ offset, limit }) {
      const totals = db
        .select({ total: count().as("total") })
        .from(restrictions)
        .where(active)
        .as("totals");
      const page = db
        .select()
        .from(restrictions)
        .where(active)
        .orderBy(desc(restrictions.restrictedUntil), desc(restrictions.userId))
        .offset(offset)
        .limit(limit)
        .as("page");
      const results = await db
        .select({ total: totals.total, item: restrictionFields(page) })
        .from(totals)
        .leftJoin(page, sql`true`)
        .orderBy(desc(page.restrictedUntil), desc(page.userId));
      return { total: results[0]?.total ?? 0, items: results.flatMap(({ item }) => (item ? [item] : [])) };
    },
  };
}
