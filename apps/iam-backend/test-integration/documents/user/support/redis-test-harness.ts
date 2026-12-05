import {
  createSubjectFactsRedisCache,
  DocumentFactsCacheRecordSchema,
  SUBJECT_FACTS_CACHE_KEY_PREFIX,
} from "@backend/documents/core/user/subject-facts";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

const key = (subjectIdentifier: string) => `${SUBJECT_FACTS_CACHE_KEY_PREFIX}${subjectIdentifier}`;
export type RedisTestScope = Awaited<ReturnType<ReturnType<typeof createRedisTestHarness>["createScope"]>>;

export function createRedisTestHarness() {
  const harness = createExclusiveRedisTestHarness();
  return {
    reset: harness.reset,
    close: harness.close,
    async createScope() {
      const {
        clients: { firstRedis, secondRedis, observerRedis },
        close,
      } = await harness.openScope("user-document:subject-facts", ["firstRedis", "secondRedis", "observerRedis"]);
      return {
        firstRedis,
        firstCache: createSubjectFactsRedisCache(firstRedis),
        secondCache: createSubjectFactsRedisCache(secondRedis),
        async readPublishedUserDocumentRecord(subjectIdentifier: string) {
          const stored = await observerRedis.get(key(subjectIdentifier));
          return stored === null ? null : DocumentFactsCacheRecordSchema.parse(JSON.parse(stored));
        },
        async readPublishedUserDocumentTtl(subjectIdentifier: string) {
          return await observerRedis.pttl(key(subjectIdentifier));
        },
        close,
      };
    },
  };
}
