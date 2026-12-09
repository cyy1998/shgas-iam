import { expect, test } from "bun:test";
import type { Database, DbClient } from "@backend/platform/db";
import { customAttributeDefinitions, organizationClosures, organizations } from "@backend/platform/db/schema/public";
import { OrganizationLevel, OrganizationStatus, OrganizationType } from "@iam/contracts-core";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { createOrganizationDocumentSourceReader, OrganizationDocumentSourceIntegrityError } from "../builder";
import { createOrganizationDocumentProcessor } from "../processor";

type OrganizationRow = typeof organizations.$inferSelect;

function orgRow(
  overrides: Partial<OrganizationRow> & Pick<OrganizationRow, "id" | "orgCode" | "orgName" | "path" | "level">,
): OrganizationRow {
  const now = new Date("2026-10-26T00:00:00Z");
  return {
    parentId: -1,
    businessParentId: -1,
    orgType: OrganizationType.Department,
    orderNum: 0,
    isVirtual: false,
    isEntity: false,
    customAttributes: {},
    status: OrganizationStatus.Enable,
    isDelete: false,
    createTime: now,
    updateTime: now,
    ...overrides,
  };
}

function createFakeReaderDb(data: {
  organizations: readonly OrganizationRow[];
  closures: ReadonlyArray<{ descendantId: number; ancestor: OrganizationRow | null; depth: number }>;
  definitions?: ReadonlyArray<{ entityType: "organization"; code: string; enabled: boolean }>;
}) {
  const dialect = new PgDialect();
  const queries: Array<{ table: string; sql: string; params: unknown[] }> = [];

  const db = {
    select() {
      let table: unknown;
      let whereClause: SQL | undefined;
      const chain = {
        from(t: unknown) {
          table = t;
          return chain;
        },
        leftJoin() {
          return chain;
        },
        where(condition: SQL) {
          whereClause = condition;
          return chain;
        },
        orderBy() {
          return chain;
        },
        // biome-ignore lint/suspicious/noThenProperty: minimal Drizzle query stub
        then(onFulfilled: (rows: unknown[]) => unknown, onRejected?: (reason: unknown) => unknown) {
          const compiled = whereClause ? dialect.sqlToQuery(whereClause) : { sql: "", params: [] };
          const tableName =
            table === organizations
              ? "organization"
              : table === organizationClosures
                ? "organization_closure"
                : table === customAttributeDefinitions
                  ? "custom_attribute_definition"
                  : "unknown";
          queries.push({ table: tableName, sql: compiled.sql, params: compiled.params });
          let rows: unknown[] = [];
          if (table === organizations) {
            const ids = new Set(compiled.params.filter((p): p is number => typeof p === "number"));
            rows = data.organizations.filter((row) => ids.has(row.id));
          } else if (table === organizationClosures) {
            const ids = new Set(compiled.params.filter((p): p is number => typeof p === "number"));
            rows = data.closures
              .filter((row) => ids.has(row.descendantId))
              .sort((left, right) => right.depth - left.depth);
          } else if (table === customAttributeDefinitions) {
            rows = [...(data.definitions ?? [])];
          }
          return Promise.resolve(rows).then(onFulfilled, onRejected);
        },
      };
      return chain;
    },
  } as unknown as DbClient;

  return { db, queries };
}

test("readDocuments batches organization, closure, and custom attribute queries while isolating per-target integrity errors", async () => {
  const root = orgRow({
    id: 1,
    orgCode: "ROOT",
    orgName: "Root",
    path: "/1",
    level: OrganizationLevel.One,
    customAttributes: { featured: true, hidden: "ignored" },
  });
  const child = orgRow({
    id: 2,
    orgCode: "CHILD",
    orgName: "Child",
    parentId: 1,
    path: "/1/2",
    level: OrganizationLevel.Two,
    customAttributes: { featured: false },
  });
  const deleted = orgRow({
    id: 3,
    orgCode: "DEL",
    orgName: "Deleted",
    path: "/3",
    level: OrganizationLevel.One,
    isDelete: true,
  });
  const brokenClosure = orgRow({
    id: 4,
    orgCode: "BROKEN",
    orgName: "Broken",
    parentId: 1,
    path: "/1/4",
    level: OrganizationLevel.Two,
  });
  const badPath = orgRow({
    id: 5,
    orgCode: "BAD_PATH",
    orgName: "Bad Path",
    path: "/999",
    level: OrganizationLevel.One,
  });

  const { db, queries } = createFakeReaderDb({
    organizations: [root, child, deleted, brokenClosure, badPath],
    closures: [
      { descendantId: 1, ancestor: root, depth: 0 },
      { descendantId: 2, ancestor: root, depth: 1 },
      { descendantId: 2, ancestor: child, depth: 0 },
      { descendantId: 4, ancestor: brokenClosure, depth: 0 },
      { descendantId: 5, ancestor: badPath, depth: 0 },
    ],
    definitions: [{ entityType: "organization", code: "featured", enabled: true }],
  });

  const reader = createOrganizationDocumentSourceReader(db);
  const results = await reader.readDocuments([1, 2, 3, 4, 5, 6, 2]);

  expect(queries.map(({ table }) => table)).toEqual([
    "organization",
    "organization_closure",
    "custom_attribute_definition",
  ]);
  expect(queries[1]?.params).toEqual([1, 2, 4, 5]);

  expect(results.get(1)).toEqual({
    status: "built",
    document: {
      code: "ROOT",
      name: "Root",
      type: OrganizationType.Department,
      status: OrganizationStatus.Enable,
      level: OrganizationLevel.One,
      isVirtual: false,
      isEntity: false,
      path: [
        {
          code: "ROOT",
          name: "Root",
          type: OrganizationType.Department,
          level: OrganizationLevel.One,
          distanceToTarget: 0,
        },
      ],
      customAttributes: { featured: true },
    },
  });
  expect(results.get(2)).toMatchObject({
    status: "built",
    document: {
      code: "CHILD",
      customAttributes: { featured: false },
      path: [
        { code: "ROOT", distanceToTarget: 1 },
        { code: "CHILD", distanceToTarget: 0 },
      ],
    },
  });
  expect(results.get(3)).toEqual({ status: "built", document: null });

  const brokenResult = results.get(4);
  expect(brokenResult?.status).toBe("failed");
  if (brokenResult?.status === "failed") {
    expect(brokenResult.error).toBeInstanceOf(OrganizationDocumentSourceIntegrityError);
  }

  const badPathResult = results.get(5);
  expect(badPathResult?.status).toBe("failed");
  if (badPathResult?.status === "failed") {
    expect(badPathResult.error).toBeInstanceOf(OrganizationDocumentSourceIntegrityError);
  }

  const missingResult = results.get(6);
  expect(missingResult?.status).toBe("failed");
  if (missingResult?.status === "failed") {
    expect(missingResult.error).toBeInstanceOf(OrganizationDocumentSourceIntegrityError);
    expect(missingResult.error.message).toBe("Organization Document source is missing");
  }
});

test("readDocuments skips closure and custom attribute queries when unnecessary", async () => {
  const deleted = orgRow({
    id: 10,
    orgCode: "DEL",
    orgName: "Deleted",
    path: "/10",
    level: OrganizationLevel.One,
    isDelete: true,
  });
  const { db, queries } = createFakeReaderDb({ organizations: [deleted], closures: [] });
  const reader = createOrganizationDocumentSourceReader(db);

  expect((await reader.readDocuments([])).size).toBe(0);
  expect(queries).toHaveLength(0);

  const onlyDeleted = await reader.readDocuments([10]);
  expect(onlyDeleted.get(10)).toEqual({ status: "built", document: null });
  expect(queries.map(({ table }) => table)).toEqual(["organization"]);
});

test("organization processor lockAndPublishMany emits fixed-shape CTE and omits null jsonb fields", async () => {
  const dialect = new PgDialect();
  const executed: Array<{ sql: string; params: unknown[] }> = [];
  const fakeDb = {
    async transaction<T>(callback: (tx: unknown) => Promise<T>) {
      const tx = {
        async execute(query: SQL) {
          const compiled = dialect.sqlToQuery(query);
          executed.push(compiled);
          if (compiled.sql.includes("jsonb_to_recordset")) {
            return [{ targetId: 1, published: true }];
          }
          if (compiled.sql.includes("SET status='processed'")) {
            return [{ targetId: 1 }];
          }
          return [];
        },
      };
      return await callback(tx);
    },
    async execute(query: SQL) {
      executed.push(dialect.sqlToQuery(query));
      return [];
    },
  } as unknown as Database;

  const processor = createOrganizationDocumentProcessor({
    db: fakeDb,
    jobProducer: {
      enqueueOutboxEntries: async () => ({ enqueued: 0 }),
      enqueueRebuilds: async () => ({ enqueued: 0 }),
    },
    clock: { nowDate: () => new Date("2026-10-26T10:00:00Z") },
  });

  const tombstoneResult = await processor.publishPrepared({
    organizationId: 1,
    version: "3",
    processingToken: "10000000-0000-4000-8000-000000000001",
    document: null,
    rebuiltAt: new Date("2026-10-26T09:59:00Z"),
  });
  expect(tombstoneResult).toEqual({ status: "published" });

  const publishStatement = executed.find(({ sql }) => sql.includes("jsonb_to_recordset"));
  const processedStatement = executed.find(({ sql }) => sql.includes("SET status='processed'"));
  expect(publishStatement).toBeDefined();
  expect(processedStatement).toBeDefined();
  expect(publishStatement?.sql).toContain("ANY($1::integer[])");
  expect(publishStatement?.sql).toContain("jsonb_to_recordset($2::text::jsonb)");
  expect(processedStatement?.sql).toContain("FROM unnest(");

  const payload = JSON.parse(String(publishStatement?.params[1])) as Record<string, unknown>[];
  expect(payload).toHaveLength(1);
  expect(payload[0]).not.toHaveProperty("path");
  expect(payload[0]).not.toHaveProperty("custom_attributes");
  expect(payload[0]).toMatchObject({
    organization_id: 1,
    version: "3",
    search_visible: false,
    path_codes: null,
    rebuilt_at: "2026-10-26T09:59:00.000Z",
  });
});
