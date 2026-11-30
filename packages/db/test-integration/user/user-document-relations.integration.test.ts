import { afterAll, beforeAll, expect, test } from "bun:test";
import { UserDocumentWorkStatus } from "@iam/contracts";
import { userDocumentRebuildStates, userDocuments, users } from "@iam/db/schema";
import { createDrizzlePostgresTestHarness } from "@iam/db/testing";

let harness: Awaited<ReturnType<typeof createDrizzlePostgresTestHarness>>;
const notices: (string | undefined)[] = [];

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness({
    client: { onnotice: (notice) => notices.push(notice.message) },
  });
  const accounts = await harness.db
    .insert(users)
    .values([
      { id: 10, username: "published", name: "Published" },
      { id: 11, username: "deleted", name: "Deleted", isDelete: true },
      { id: 12, username: "unpublished", name: "Unpublished" },
    ])
    .returning();
  await harness.db.insert(userDocuments).values(
    accounts
      .filter((account) => account.id !== 12)
      .map((account) => ({
        userId: account.id,
        subjectIdentifier: account.subjectIdentifier,
        schemaVersion: 1,
        sourceVersion: String(account.id),
        publishedAt: new Date("2026-10-26T00:00:00Z"),
        document: account.isDelete ? null : { user: { username: account.username } },
      })),
  );
  await harness.db.insert(userDocumentRebuildStates).values([
    { userId: 10, version: "10", status: UserDocumentWorkStatus.Processed },
    { userId: 11, version: "11", status: UserDocumentWorkStatus.Processed },
  ]);
});

test("passes PostgreSQL notices from the fixture connection to the supplied callback", async () => {
  await harness.sql`DO $$ BEGIN RAISE NOTICE 'fixture notice'; END $$`;
  expect(notices).toContain("fixture notice");
});

afterAll(async () => {
  await harness?.close();
});

test("loads each user's own document and rebuild state, preserving tombstones and absent records", async () => {
  const accounts = await harness.db.query.users.findMany({
    columns: { id: true },
    orderBy: { id: "asc" },
    with: {
      document: { columns: { userId: true, sourceVersion: true, document: true } },
      rebuildState: { columns: { userId: true, version: true, status: true } },
    },
  });

  expect(accounts).toEqual([
    {
      id: 10,
      document: { userId: 10, sourceVersion: "10", document: { user: { username: "published" } } },
      rebuildState: { userId: 10, version: "10", status: UserDocumentWorkStatus.Processed },
    },
    {
      id: 11,
      document: { userId: 11, sourceVersion: "11", document: null },
      rebuildState: { userId: 11, version: "11", status: UserDocumentWorkStatus.Processed },
    },
    { id: 12, document: null, rebuildState: null },
  ]);
});
