import { afterAll, beforeAll, expect, test } from "bun:test";
import { userDocuments, users } from "@backend/platform/db/schema/public";
import { createDrizzlePostgresTestHarness } from "@backend/platform/db/testing";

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
      { id: 13, username: "absent", name: "Absent" },
    ])
    .returning();
  await harness.db.insert(userDocuments).values(
    accounts
      .filter((account) => account.id < 12)
      .map((account) => ({
        userId: account.id,
        subjectIdentifier: account.subjectIdentifier,
        schemaVersion: 2,
        sourceVersion: String(account.id),
        requestedVersion: String(account.id),
        publishedAt: new Date("2026-10-26T00:00:00Z"),
        searchVisible: !account.isDelete,
        ...(account.isDelete
          ? {}
          : {
              username: account.username,
              name: account.name,
              userType: account.userType,
              status: account.status,
              publicEmployments: [],
              employmentRoles: { global: [], clients: {} },
              orgPathCodes: [],
              roleKeys: [],
            }),
      })),
  );
  await harness.db.insert(userDocuments).values({
    userId: 12,
    requestedVersion: "1",
    dirtyAt: new Date(),
    searchVisible: false,
  });
});

test("passes PostgreSQL notices from the fixture connection to the supplied callback", async () => {
  await harness.sql`DO $$ BEGIN RAISE NOTICE 'fixture notice'; END $$`;
  expect(notices).toContain("fixture notice");
});

afterAll(async () => {
  await harness?.close();
});

test("distinguishes published, deleted, unpublished and absent user documents", async () => {
  const accounts = await harness.db.query.users.findMany({
    columns: { id: true },
    orderBy: { id: "asc" },
    with: {
      document: {
        columns: { userId: true, requestedVersion: true, sourceVersion: true, username: true, searchVisible: true },
      },
    },
  });

  expect(accounts).toEqual([
    {
      id: 10,
      document: { userId: 10, requestedVersion: "10", sourceVersion: "10", username: "published", searchVisible: true },
    },
    {
      id: 11,
      document: { userId: 11, requestedVersion: "11", sourceVersion: "11", username: null, searchVisible: false },
    },
    {
      id: 12,
      document: { userId: 12, requestedVersion: "1", sourceVersion: null, username: null, searchVisible: false },
    },
    { id: 13, document: null },
  ]);
});
