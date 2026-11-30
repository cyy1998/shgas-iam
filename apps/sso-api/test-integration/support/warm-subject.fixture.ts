import { randomUUID } from "node:crypto";
import type { SubjectFactsSnapshot } from "@iam/client-subject-projection";
import { relations } from "@iam/db/relations";
import { createSubjectFactsReader, createSubjectFactsRedisCache } from "@iam/documents/user/subject-facts";
import { createSubjectAccessBarrier } from "@iam/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { createTestResourceCleanupStack } from "@iam/test-support/external-test-resources";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { apiRedis } from "./fixture-lifecycle";

export async function createWarmSubjectFixture({
  profile,
  userId = 1,
}: {
  profile: SubjectFactsSnapshot["profile"];
  userId?: number;
}) {
  const resources = createTestResourceCleanupStack();
  try {
    const scope = await apiRedis.openScope("warm-subject", ["reader"]);
    resources.registerCleanup(scope.close);
    const redis = scope.clients.reader;
    const subjectIdentifier = randomUUID();
    const now = new Date();
    const keyPrefix = `${scope.keyPrefix}barrier:`;
    const cache = createSubjectFactsRedisCache(redis, { keyPrefix: `${scope.keyPrefix}facts:` });
    const store = createRedisSubjectAccessStore({ redis, keyPrefix });
    const observations = { barrierHits: 0, barrierMisses: 0, factsHits: 0, factsSourceReads: 0, factsSql: 0 };
    const barrier = createSubjectAccessBarrier({
      clock: { nowDate: () => new Date() },
      random: { uuid: randomUUID },
      store: {
        ...store,
        async read(subject) {
          const record = await store.read(subject);
          // Subject Access has no origin fallback. A missing Redis record fails closed.
          if (record === null) observations.barrierMisses++;
          else observations.barrierHits++;
          return record;
        },
      },
    });
    const sql = postgres({ host: "127.0.0.1", port: 1, connect_timeout: 1 });
    resources.registerCleanup(() => sql.end());
    const subjectFacts = createSubjectFactsReader({
      cache,
      db: drizzle({
        client: sql,
        relations,
        logger: {
          logQuery() {
            observations.factsSql++;
          },
        },
      }),
      observability: {
        record(observation) {
          if (observation.operation === "cache-read" && observation.outcome === "hit") observations.factsHits++;
          if (observation.operation === "document-load") observations.factsSourceReads++;
        },
      },
    });
    await createSubjectAccessBootstrap({ redis, keyPrefix, random: { uuid: randomUUID } }).seedMany(
      [{ subjectIdentifier, state: "enabled" }],
      now,
    );
    await cache.publish({
      kind: "document",
      userId,
      schemaVersion: 1,
      sourceVersion: "1",
      publishedAt: now.toISOString(),
      subjectIdentifier,
      facts: { profile, employments: [] },
    });
    apiRedis.registerStopExecutor(resources.close);
    return { subject: { subjectIdentifier, barrier, subjectFacts }, observations };
  } catch (error) {
    return await resources.cleanupAfterFailure(error);
  }
}
