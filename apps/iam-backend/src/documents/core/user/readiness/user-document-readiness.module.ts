import type { Database, DbClient } from "@backend/platform/db";
import type { PublishedUserDocument } from "../document";
import type { UserDocumentProjectionBundle } from "../worker/user-document-projection";
import { createCurrentUserDocumentProjectionBundle } from "../worker/user-document-projection";
import { createUserDocumentPostgresGate } from "./user-document-readiness";
import { createUserDocumentReadinessRepository } from "./user-document-readiness.repository";

export function createUserDocumentPostgresReadinessWithProjection<TDocument extends PublishedUserDocument>(input: {
  db: Database;
  projection: UserDocumentProjectionBundle<TDocument>;
  clock: { nowDate: () => Date };
  config: { buildBatchSize: number };
}) {
  return {
    async verify(options: { batchSize: number; signal?: AbortSignal }) {
      options.signal?.throwIfAborted();
      const observedAt = input.clock.nowDate();
      return await input.db.transaction(
        async (tx) => {
          const report = await createUserDocumentPostgresGate({
            schemaVersion: input.projection.schemaVersion,
            repository: createReadinessRepository({ ...input, db: tx }),
            clock: { nowDate: () => observedAt },
          }).verify(options);
          options.signal?.throwIfAborted();
          return report;
        },
        { isolationLevel: "repeatable read", accessMode: "read only" },
      );
    },
  };
}

export function createCurrentUserDocumentPostgresReadiness(
  input: Omit<Parameters<typeof createUserDocumentPostgresReadinessWithProjection>[0], "projection">,
) {
  return createUserDocumentPostgresReadinessWithProjection({
    ...input,
    projection: createCurrentUserDocumentProjectionBundle(),
  });
}

function createReadinessRepository<TDocument extends PublishedUserDocument>(input: {
  db: DbClient;
  projection: UserDocumentProjectionBundle<TDocument>;
  config: { buildBatchSize: number };
}) {
  return createUserDocumentReadinessRepository(input.db, {
    projection: input.projection,
    buildBatchSize: input.config.buildBatchSize,
  });
}
