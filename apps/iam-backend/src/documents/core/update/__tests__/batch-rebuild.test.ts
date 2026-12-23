import { expect, test } from "bun:test";
import { relations } from "@backend/platform/db/relations";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { createDocumentBatchRebuilder, type DocumentBuildResult } from "../index";

const requests = [7, 2, 13].map((targetId) => ({ targetId, version: "9007199254740993" }));

type Row = { name: string };

function fixture(results: DocumentBuildResult<Row>[], options: { lostCommit?: Error } = {}) {
  const effects: string[] = [];
  const db = Object.assign(drizzle.mock({ relations }), {
    async transaction<T>(run: (tx: unknown) => Promise<T>, config?: { accessMode: string }) {
      const readOnly = config?.accessMode === "read only";
      const result = await run({
        async execute() {
          if (readOnly) return requests.map(({ targetId }) => ({ targetId, pending: true }));
          return requests.map(({ targetId }) => ({ targetId, published: true }));
        },
      });
      if (!readOnly && options.lostCommit) throw options.lostCommit;
      return result;
    },
  });
  const { rebuild } = createDocumentBatchRebuilder({
    db,
    kind: "organization",
    batchSize: 100,
    clock: { nowDate: () => new Date() },
    buildMany: async () => results,
    assignments: sql`name = p.name`,
    async onPublished(row) {
      effects.push(row.name);
    },
  });
  return { rebuild, effects };
}

const built = requests.map((request) => ({
  ...request,
  status: "built" as const,
  row: { name: String(request.targetId) },
}));

test("matches out-of-order results by target and excludes a failed build from the publication guard", async () => {
  const error = new Error("missing source");
  const { rebuild, effects } = fixture(
    built.toReversed().map((item) => (item.targetId === 2 ? { ...item, status: "failed", error } : item)),
  );
  const guarded: number[][] = [];
  const result = await rebuild(requests, async (_tx, batch) => {
    guarded.push(batch.map(({ targetId }) => targetId));
  });
  expect(result).toEqual({ published: [7, 13], stale: [], failed: [{ targetId: 2, error }] });
  expect(guarded).toEqual([[7, 13]]);
  expect(effects).toEqual(["7", "13"]);
});

test("rejects a version mismatch before any part of the batch can publish", async () => {
  const { rebuild, effects } = fixture(built.map((item) => (item.targetId === 13 ? { ...item, version: "1" } : item)));
  let guarded = false;
  const result = await rebuild(requests, async () => {
    guarded = true;
  });
  expect(result.failed.map(({ targetId }) => targetId)).toEqual([7, 2, 13]);
  expect(guarded).toBe(false);
  expect(effects).toEqual([]);
});

test("splits by UTF-8 bytes, publishes an oversized document alone and retains earlier commits on guard failure", async () => {
  const { rebuild, effects } = fixture(
    built.map((item) => ({
      ...item,
      row: { name: "中".repeat(item.targetId === 7 ? 400_000 : 175_000) },
    })),
  );
  const lost = Object.assign(new Error("expired attempt"), { code: "23514" });
  const guarded: number[][] = [];
  const result = await rebuild(requests, async (_tx, batch) => {
    guarded.push(batch.map(({ targetId }) => targetId));
    if (batch.some(({ targetId }) => targetId === 13)) throw lost;
  });
  expect(guarded).toEqual([[7], [2], [13]]);
  expect(result).toEqual({ published: [7, 2], stale: [], failed: [{ targetId: 13, error: lost }] });
  expect(effects).toHaveLength(2);
});

test("a lost commit acknowledgement never triggers a retry or cache invalidation", async () => {
  const lostCommit = Object.assign(new Error("connection lost"), { code: "40001" });
  const { rebuild, effects } = fixture(built, { lostCommit });
  let attempts = 0;
  const result = await rebuild(requests, async () => {
    attempts++;
  });
  expect(attempts).toBe(1);
  expect(result).toEqual({
    published: [],
    stale: [],
    failed: requests.map(({ targetId }) => ({ targetId, error: lostCommit })),
  });
  expect(effects).toEqual([]);
});

test("an aborted guard prevents publication for every target it guarded", async () => {
  const { rebuild, effects } = fixture(built);
  const controller = new AbortController();
  const error = new Error("shutdown");
  const result = await rebuild(requests, async () => controller.abort(error), controller.signal);
  expect(result).toEqual({
    published: [],
    stale: [],
    failed: requests.map(({ targetId }) => ({ targetId, error })),
  });
  expect(effects).toEqual([]);
});

test("a deadlock while fencing the active attempts retries after rollback", async () => {
  const { rebuild, effects } = fixture(built);
  let attempts = 0;
  const result = await rebuild(requests, async () => {
    if (++attempts === 1) throw Object.assign(new Error("deadlock"), { code: "40P01" });
  });
  expect(attempts).toBe(2);
  expect(result).toEqual({ published: [7, 2, 13], stale: [], failed: [] });
  expect(effects).toHaveLength(3);
});
