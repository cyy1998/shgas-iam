import type { DbClient } from "@backend/platform/db";
import { users } from "@backend/platform/db/schema/public";
import { UserStatus } from "@iam/contracts-core";
import { eq } from "drizzle-orm";
import { z } from "zod";
import { SubjectAccessUnavailableError } from "./errors";

const CachedSubjectAccessRecordSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({
    kind: z.literal("present"),
    subjectIdentifier: z.uuid(),
    enabled: z.boolean(),
    accessVersion: z.number().int().positive(),
  }),
]);

export type SubjectAccessRecord = { kind: "absent" } | { kind: "present"; enabled: boolean; accessVersion: number };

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
        const parsed = CachedSubjectAccessRecordSchema.parse(JSON.parse(cached));
        if (parsed.kind === "absent") return { kind: "absent" };
        if (parsed.subjectIdentifier === subjectIdentifier) {
          return { kind: "present", enabled: parsed.enabled, accessVersion: parsed.accessVersion };
        }
        await invalidate(subjectIdentifier);
      } catch {
        await invalidate(subjectIdentifier);
      }
    }

    let record: SubjectAccessRecord;
    let cacheEnvelope: z.infer<typeof CachedSubjectAccessRecordSchema>;
    try {
      const [row] = await db
        .select({ status: users.status, isDelete: users.isDelete, accessVersion: users.accessVersion })
        .from(users)
        .where(eq(users.subjectIdentifier, subjectIdentifier))
        .limit(1);
      if (row) {
        const enabled = !row.isDelete && row.status === UserStatus.Enable;
        record = { kind: "present", enabled, accessVersion: row.accessVersion };
        cacheEnvelope = { kind: "present", subjectIdentifier, enabled, accessVersion: row.accessVersion };
      } else {
        record = { kind: "absent" };
        cacheEnvelope = { kind: "absent" };
      }
    } catch (cause) {
      throw new SubjectAccessUnavailableError(cause);
    }

    try {
      await redis.set(key, JSON.stringify(cacheEnvelope), "EX", ttlSeconds);
    } catch {
      // The PostgreSQL result is usable even if Redis could not store it.
    }
    return record;
  }

  return { read, invalidate };
}

export type SubjectAccessStore = ReturnType<typeof createSubjectAccessStore>;
