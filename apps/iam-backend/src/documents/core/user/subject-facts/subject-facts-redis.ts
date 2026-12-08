import type { DocumentFactsCacheRecord } from "../document";

export interface SubjectFactsRedisClient {
  get(key: string): Promise<string | null>;
  setex(key: string, seconds: number, value: string): Promise<unknown>;
  del(key: string): Promise<unknown>;
}
export const SUBJECT_FACTS_CACHE_KEY_PREFIX = "user-document:subject-facts:v2:";

export function createSubjectFactsRedisCache(
  redis: SubjectFactsRedisClient,
  logger?: { warn(fields: { subjectIdentifier: string }, message: string): void },
  ttlSeconds = 30,
) {
  const key = (subjectIdentifier: string) => `${SUBJECT_FACTS_CACHE_KEY_PREFIX}${subjectIdentifier}`;
  return {
    read: (subjectIdentifier: string) => redis.get(key(subjectIdentifier)),
    write: (record: DocumentFactsCacheRecord) =>
      redis.setex(key(record.subjectIdentifier), ttlSeconds, JSON.stringify(record)),
    async invalidate(subjectIdentifier: string) {
      try {
        await redis.del(key(subjectIdentifier));
      } catch {
        try {
          logger?.warn({ subjectIdentifier }, "Subject Facts cache invalidation failed");
        } catch {
          // Cache expiry remains the fallback if invalidation or logging fails.
        }
      }
    },
  };
}
