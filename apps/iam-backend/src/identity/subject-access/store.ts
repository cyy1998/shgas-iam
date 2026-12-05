import type { DbClient } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { SubjectAccessUnavailableError } from "./errors";

const SubjectAccessRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("present"), enabled: z.boolean(), accessVersion: z.number().int().positive() }),
]);

export type SubjectAccessRecord = z.infer<typeof SubjectAccessRecordSchema>;

interface SubjectAccessStoreOptions {
  db: Pick<DbClient, "select">;
  redis: {
    get(key: string): Promise<string | null>;
    set(key: string, value: string, expiry: "EX", ttlSeconds: number): Promise<unknown>;
    del(key: string): Promise<unknown>;
  };
  ttlSeconds?: number;
  logger?: { warn(fields: { subjectIdentifier: string }, message: string): void };
}

function cacheKey(subjectIdentifier: string) {
  return `iam:subject-access:v1:${subjectIdentifier}`;
}

export function createSubjectAccessStore({ db, redis, ttlSeconds = 15, logger }: SubjectAccessStoreOptions) {
  async function invalidate(subjectIdentifier: string) {
    try {
      await redis.del(cacheKey(subjectIdentifier));
    } catch {
      try {
        logger?.warn({ subjectIdentifier }, "Subject Access cache invalidation failed");
      } catch {
        // Cache expiry remains the fallback if invalidation or logging fails.
      }
    }
  }

  async function read(subjectIdentifier: string): Promise<SubjectAccessRecord> {
    const key = cacheKey(subjectIdentifier);
    let cached: string | null = null;
    try {
      cached = await redis.get(key);
    } catch {
      // PostgreSQL remains available independently of Redis.
    }
    if (cached !== null) {
      try {
        return SubjectAccessRecordSchema.parse(JSON.parse(cached));
      } catch {
        await invalidate(subjectIdentifier);
      }
    }

    let record: SubjectAccessRecord;
    try {
      const [row] = await db
        .select({ status: users.status, isDelete: users.isDelete, accessVersion: users.accessVersion })
        .from(users)
        .where(eq(users.subjectIdentifier, subjectIdentifier))
        .limit(1);
      record = row
        ? {
            kind: "present",
            enabled: !row.isDelete && row.status === UserStatus.Enable,
            accessVersion: row.accessVersion,
          }
        : { kind: "absent" };
    } catch (cause) {
      throw new SubjectAccessUnavailableError(cause);
    }

    try {
      await redis.set(key, JSON.stringify(record), "EX", ttlSeconds);
    } catch {
      // The PostgreSQL result is usable even if Redis could not store it.
    }
    return record;
  }

  return { read, invalidate };
}

export type SubjectAccessStore = ReturnType<typeof createSubjectAccessStore>;
