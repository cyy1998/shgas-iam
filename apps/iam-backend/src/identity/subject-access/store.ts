import type { DbClient } from "@backend/platform/db";
import { UserStatus } from "@iam/contracts-core";
import { createSubjectAccessStoreCore } from "./internal/store-core";

export type { SubjectAccessRecord, SubjectAccessStore } from "./internal/store-core";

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

let dbSourceDeps:
  | Promise<{
      users: typeof import("@backend/platform/db/schema/public")["users"];
      eq: typeof import("drizzle-orm")["eq"];
    }>
  | undefined;

function loadDbSourceDeps() {
  if (!dbSourceDeps) {
    dbSourceDeps = Promise.all([import("@backend/platform/db/schema/public"), import("drizzle-orm")])
      .then(([{ users }, { eq }]) => ({ users, eq }))
      .catch((error) => {
        dbSourceDeps = undefined;
        throw error;
      });
  }
  return dbSourceDeps;
}

export function createSubjectAccessStore({ db, redis, ttlSeconds = 15, logger }: SubjectAccessStoreOptions) {
  return createSubjectAccessStoreCore({
    logger,
    async sourceReader(subjectIdentifier) {
      const { users, eq } = await loadDbSourceDeps();
      const [row] = await db
        .select({ status: users.status, isDelete: users.isDelete, accessVersion: users.accessVersion })
        .from(users)
        .where(eq(users.subjectIdentifier, subjectIdentifier))
        .limit(1);
      if (!row) return { kind: "absent" };
      return {
        kind: "present",
        enabled: !row.isDelete && row.status === UserStatus.Enable,
        accessVersion: row.accessVersion,
      };
    },
    cache: {
      read: (subjectIdentifier) => redis.get(cacheKey(subjectIdentifier)),
      async write(subjectIdentifier, serialized) {
        await redis.set(cacheKey(subjectIdentifier), serialized, "EX", ttlSeconds);
      },
      async invalidate(subjectIdentifier) {
        await redis.del(cacheKey(subjectIdentifier));
      },
    },
  });
}
