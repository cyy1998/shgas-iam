import { expect, test } from "bun:test";
import type { Database } from "@backend/platform/db";
import { UserDocumentRebuildReason, userDocumentRebuildStates, users } from "@backend/platform/db/schema/public";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { publication } from "../../__tests__/document-fixture";
import type { RebuildUserDocumentJobPayload } from "../../work.types";
import { createCurrentUserDocumentProjectionBundle } from "../user-document-projection";
import { createUserDocumentUpdateProcessor } from "../user-document-update.processor";

const dialect = new PgDialect();
const observedAt = new Date("2026-10-26T10:00:00Z");

function createFakeUserDb(options: {
  outboxMode?: "expand" | "replay";
  outboxSource?: Record<string, unknown>;
  replayRequests?: Array<{ targetId: number; version: string }>;
  rebuildStateRows?: Array<typeof userDocumentRebuildStates.$inferSelect>;
  userIds?: number[];
  lockAndPublishRows?: Array<{ targetId: number; published: boolean }>;
}) {
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const selectedTables: string[] = [];
  const updatedTables: string[] = [];
  let claimedToken: string | null = null;

  function makeSelect(tableStore: string[]) {
    return () => {
      let table: unknown;
      const chain = {
        from(t: unknown) {
          table = t;
          return chain;
        },
        where() {
          return chain;
        },
        orderBy() {
          return chain;
        },
        limit() {
          return chain;
        },
        // biome-ignore lint/suspicious/noThenProperty: minimal Drizzle query stub
        then(onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          if (table === userDocumentRebuildStates) {
            tableStore.push("user_document_rebuild_state");
            return Promise.resolve(options.rebuildStateRows ?? []).then(onFulfilled, onRejected);
          }
          if (table === users) {
            tableStore.push("users");
            return Promise.resolve((options.userIds ?? []).map((userId) => ({ userId }))).then(onFulfilled, onRejected);
          }
          tableStore.push("other");
          return Promise.resolve([]).then(onFulfilled, onRejected);
        },
      };
      return chain;
    };
  }

  function makeUpdate() {
    return (table: unknown) => {
      updatedTables.push(table === userDocumentRebuildStates ? "user_document_rebuild_state" : "other");
      return {
        set() {
          return {
            where() {
              return Promise.resolve([]);
            },
          };
        },
      };
    };
  }

  function makeInsert() {
    return () => ({
      values() {
        return Promise.resolve([]);
      },
    });
  }

  async function executeSql(query: SQL) {
    const compiled = dialect.sqlToQuery(query);
    executed.push(compiled);
    if (compiled.sql.startsWith('UPDATE "user_document_outbox"') && compiled.sql.includes("RETURNING id")) {
      claimedToken = String(compiled.params[0]);
      return options.outboxMode === "replay" ? [] : [{ id: "20000000-0000-4000-8000-000000000001" }];
    }
    if (compiled.sql.includes("SELECT status, rebuild_requests AS requests")) {
      return [{ status: "processed", requests: options.replayRequests ?? [] }];
    }
    if (compiled.sql.includes("SELECT status, processing_token AS token")) {
      return [
        {
          status: "processing",
          token: claimedToken,
          source: options.outboxSource ?? {
            change: { kind: "user", userId: 7 },
            requestId: "req-42",
            traceId: "trace-99",
          },
        },
      ];
    }
    if (compiled.sql.startsWith('INSERT INTO "user_document_rebuild_state"')) {
      const ids = compiled.params.find((param): param is number[] => Array.isArray(param)) ?? [];
      return ids.map((targetId) => ({ targetId, version: "1" }));
    }
    if (compiled.sql.includes("jsonb_to_recordset")) {
      return options.lockAndPublishRows ?? [{ targetId: 1, published: true }];
    }
    if (
      compiled.sql.startsWith('UPDATE "user_document_rebuild_state"') &&
      compiled.sql.includes("SET status='processed'")
    ) {
      const ids = compiled.params[2] as number[];
      return ids.map((targetId) => ({ targetId }));
    }
    return [];
  }

  const db = {
    select: makeSelect(selectedTables),
    update: makeUpdate(),
    insert: makeInsert(),
    execute: executeSql,
    async transaction<T>(callback: (tx: unknown) => Promise<T>) {
      const tx = {
        select: makeSelect(selectedTables),
        update: makeUpdate(),
        insert: makeInsert(),
        execute: executeSql,
      };
      return await callback(tx);
    },
  } as unknown as Database;

  return { db, executed, selectedTables, updatedTables };
}

test("processOutbox expanded path writes metadata inside registerRebuilds and enqueues without re-reading rebuild_state", async () => {
  const jobs: RebuildUserDocumentJobPayload[] = [];
  const { db, executed, selectedTables, updatedTables } = createFakeUserDb({
    outboxMode: "expand",
    outboxSource: { change: { kind: "user", userId: 7 }, requestId: "req-42", traceId: "trace-99" },
  });

  const processor = createUserDocumentUpdateProcessor({
    db,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => observedAt },
    batchSize: 10,
    subjectFactsCache: { invalidate: async () => {} },
    jobProducer: {
      enqueueOutboxEntries: async (entries) => ({ enqueued: entries.length, jobIds: [] }),
      async enqueueRebuildJobs(payloads) {
        jobs.push(...payloads);
        return { enqueued: payloads.length, jobIds: [] };
      },
    },
  });

  const result = await processor.processOutbox({ outboxId: "20000000-0000-4000-8000-000000000001" });
  expect(result).toEqual({ status: "expanded", registered: 1 });
  expect(updatedTables).toEqual([]);
  expect(selectedTables).toEqual([]);

  const registerQuery = executed.find(({ sql }) => sql.startsWith('INSERT INTO "user_document_rebuild_state"'));
  expect(registerQuery?.sql).toContain('"reason_codes", "request_id", "trace_id"');
  expect(registerQuery?.sql).toContain("FROM unnest(");
  expect(registerQuery?.params).toContain(JSON.stringify([UserDocumentRebuildReason.UserUpdated]));
  expect(registerQuery?.params).toContain("req-42");
  expect(registerQuery?.params).toContain("trace-99");

  expect(jobs).toEqual([
    {
      userId: 7,
      version: "1",
      reason: UserDocumentRebuildReason.UserUpdated,
      requestedAt: observedAt.toISOString(),
      requestId: "req-42",
      traceId: "trace-99",
    },
  ]);
});

test("processOutbox replayed path falls back to reading user_document_rebuild_state", async () => {
  const jobs: RebuildUserDocumentJobPayload[] = [];
  const dirtyAt = new Date("2026-10-25T08:30:00Z");
  const { db, selectedTables } = createFakeUserDb({
    outboxMode: "replay",
    replayRequests: [{ targetId: 7, version: "1" }],
    rebuildStateRows: [
      {
        userId: 7,
        version: "2",
        status: "pending",
        reasonCodes: [UserDocumentRebuildReason.RoleUpdated],
        dirtyAt,
        processingStartedAt: null,
        processingToken: null,
        processedAt: null,
        attempts: 0,
        lastError: null,
        lastJobId: null,
        requestId: "stored-req",
        traceId: "stored-trace",
        createTime: dirtyAt,
        updateTime: dirtyAt,
      },
    ],
  });

  const processor = createUserDocumentUpdateProcessor({
    db,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => observedAt },
    batchSize: 10,
    subjectFactsCache: { invalidate: async () => {} },
    jobProducer: {
      enqueueOutboxEntries: async (entries) => ({ enqueued: entries.length, jobIds: [] }),
      async enqueueRebuildJobs(payloads) {
        jobs.push(...payloads);
        return { enqueued: payloads.length, jobIds: [] };
      },
    },
  });

  const result = await processor.processOutbox({ outboxId: "20000000-0000-4000-8000-000000000001" });
  expect(result).toEqual({ status: "replayed" });
  expect(selectedTables).toEqual(["user_document_rebuild_state"]);
  expect(jobs).toEqual([
    {
      userId: 7,
      version: "1",
      reason: UserDocumentRebuildReason.RoleUpdated,
      requestedAt: dirtyAt.toISOString(),
      requestId: "stored-req",
      traceId: "stored-trace",
    },
  ]);
});

test("backfillAllUsers writes backfill metadata in registerRebuilds and skips post-commit rebuild_state select", async () => {
  const jobs: RebuildUserDocumentJobPayload[] = [];
  const { db, executed, selectedTables, updatedTables } = createFakeUserDb({ userIds: [1, 2] });

  const processor = createUserDocumentUpdateProcessor({
    db,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => observedAt },
    batchSize: 10,
    subjectFactsCache: { invalidate: async () => {} },
    jobProducer: {
      enqueueOutboxEntries: async (entries) => ({ enqueued: entries.length, jobIds: [] }),
      async enqueueRebuildJobs(payloads) {
        jobs.push(...payloads);
        return { enqueued: payloads.length, jobIds: [] };
      },
    },
  });

  const result = await processor.backfillAllUsers();
  expect(result).toEqual({ registered: 2, enqueued: 2 });
  expect(updatedTables).toEqual([]);
  expect(selectedTables).toEqual(["users"]);

  const registerQuery = executed.find(({ sql }) => sql.startsWith('INSERT INTO "user_document_rebuild_state"'));
  expect(registerQuery?.params).toContain(JSON.stringify([UserDocumentRebuildReason.Backfill]));
  expect(jobs).toEqual([
    { userId: 1, version: "1", reason: UserDocumentRebuildReason.Backfill, requestedAt: observedAt.toISOString() },
    { userId: 2, version: "1", reason: UserDocumentRebuildReason.Backfill, requestedAt: observedAt.toISOString() },
  ]);
});

test("user processor lockAndPublishMany emits fixed-shape CTE and omits null jsonb fields for tombstones and live rows", async () => {
  const { db, executed } = createFakeUserDb({
    lockAndPublishRows: [{ targetId: 1, published: true }],
  });

  const processor = createUserDocumentUpdateProcessor({
    db,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => observedAt },
    batchSize: 10,
    subjectFactsCache: { invalidate: async () => {} },
    jobProducer: {
      enqueueOutboxEntries: async () => ({ enqueued: 0, jobIds: [] }),
      enqueueRebuildJobs: async () => ({ enqueued: 0, jobIds: [] }),
    },
  });

  const liveDoc = publication(1, "1");
  await processor.publishPrepared({
    targetId: 1,
    version: "1",
    processingToken: "10000000-0000-4000-8000-000000000001",
    document: liveDoc,
    rebuiltAt: observedAt,
  });

  await processor.publishPrepared({
    targetId: 1,
    version: "2",
    processingToken: "10000000-0000-4000-8000-000000000002",
    document: { ...liveDoc, sourceVersion: "2", document: null },
    rebuiltAt: observedAt,
  });

  const publishStatements = executed.filter(({ sql }) => sql.includes("jsonb_to_recordset"));
  expect(publishStatements).toHaveLength(2);
  expect(publishStatements[0]?.sql).toBe(publishStatements[1]?.sql);
  expect(publishStatements[0]?.sql).toContain("ANY($1::integer[])");
  expect(publishStatements[0]?.sql).toContain("jsonb_to_recordset($2::text::jsonb)");

  const livePayload = JSON.parse(String(publishStatements[0]?.params[1])) as Record<string, unknown>[];
  expect(livePayload[0]).not.toHaveProperty("custom_attributes");
  expect(livePayload[0]).not.toHaveProperty("responsibility_target_org_attrs");
  expect(livePayload[0]).toMatchObject({
    user_id: 1,
    version: "1",
    search_visible: true,
    org_path_codes: [],
    role_keys: [],
  });

  const tombstonePayload = JSON.parse(String(publishStatements[1]?.params[1])) as Record<string, unknown>[];
  expect(tombstonePayload[0]).not.toHaveProperty("custom_attributes");
  expect(tombstonePayload[0]).not.toHaveProperty("public_employments");
  expect(tombstonePayload[0]).not.toHaveProperty("employment_roles");
  expect(tombstonePayload[0]).not.toHaveProperty("responsibility_target_org_attrs");
  expect(tombstonePayload[0]).toMatchObject({
    user_id: 1,
    version: "2",
    search_visible: false,
    org_path_codes: null,
    role_keys: null,
  });
});
