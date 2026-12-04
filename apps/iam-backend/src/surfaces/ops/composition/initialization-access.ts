import { isDeepStrictEqual } from "node:util";
import { createInternalUserDocumentQueryRepository, parsePublishedUserDocumentRow } from "@backend/documents/core/user";
import {
  createCurrentUserDocumentPostgresReadiness,
  createCurrentUserDocumentRedisAccessReadiness,
} from "@backend/documents/core/user/maintenance";
import {
  createDocumentFactsCacheRecord,
  createSubjectFactsRedisInspector,
} from "@backend/documents/core/user/subject-facts";
import { createDocumentSubjectAccess } from "@backend/documents/jobs/documents/command";
import type { Database } from "@backend/platform/db";
import type { OpsRuntime } from "./runtime";

interface InitializationAccessDependencies {
  verifyPostgres(): Promise<{ status: "passed" | "failed" }>;
  factsArePublished(): Promise<boolean>;
  seedAccess(): Promise<{ seeded: number; retainedExisting: number }>;
  verifyAccess(): Promise<{ status: "passed" | "failed" }>;
}

export async function completeInitializationAccess(deps: InitializationAccessDependencies) {
  if ((await deps.verifyPostgres()).status !== "passed") throw new Error("initialization-postgres-publication-pending");
  if (!(await deps.factsArePublished())) throw new Error("initialization-redis-facts-pending");
  const seeded = await deps.seedAccess();
  if ((await deps.verifyAccess()).status !== "passed") throw new Error("initialization-access-not-verified");
  return seeded;
}

export async function completePublishedInitializationAccess(input: {
  db: Database;
  runtime: Pick<OpsRuntime, "clock" | "redis">;
  source: { userId: number; subjectIdentifier: string };
  username: string;
  config: { buildBatchSize: number; batchSize: number };
  signal?: AbortSignal;
}) {
  const { db, runtime, source, config, signal } = input;
  const { bootstrap } = createDocumentSubjectAccess(runtime);
  const readinessInput = { db, clock: runtime.clock, config: { buildBatchSize: config.buildBatchSize } };
  const postgres = createCurrentUserDocumentPostgresReadiness(readinessInput);
  const access = createCurrentUserDocumentRedisAccessReadiness({
    ...readinessInput,
    subjectFactsRedis: runtime.redis,
    subjectAccessBootstrap: bootstrap,
  });
  const documents = createInternalUserDocumentQueryRepository(db);
  const inspector = createSubjectFactsRedisInspector(runtime.redis);
  const batch = { batchSize: config.batchSize, signal };
  return await completeInitializationAccess({
    verifyPostgres: () => postgres.verify(batch),
    async factsArePublished() {
      signal?.throwIfAborted();
      const row = await documents.getCurrentByUsername(input.username);
      if (!row || row.userId !== source.userId || row.subjectIdentifier !== source.subjectIdentifier) return false;
      const [facts] = await inspector.inspectMany([source.subjectIdentifier]);
      return (
        facts?.status === "valid" &&
        isDeepStrictEqual(facts.record, createDocumentFactsCacheRecord(parsePublishedUserDocumentRow(row)))
      );
    },
    seedAccess() {
      signal?.throwIfAborted();
      return bootstrap.seedMany(
        [{ subjectIdentifier: source.subjectIdentifier, state: "enabled" }],
        runtime.clock.nowDate(),
      );
    },
    verifyAccess: () => access.verify(batch),
  });
}
