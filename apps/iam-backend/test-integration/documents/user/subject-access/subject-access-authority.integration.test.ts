import { describe, expect, mock, test } from "bun:test";
import { publication } from "@backend/documents/core/user/__tests__/document-fixture";
import { createSubjectAccessAuthorityRepository } from "@backend/documents/core/user/worker";
import { relations } from "@backend/platform/db/relations";
import {
  UserDocumentRebuildReason,
  UserDocumentWorkStatus,
  userDocumentOutboxEntries,
} from "@backend/platform/db/schema/public";
import type { DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { UserStatus } from "@iam/contracts-core";
import { drizzle } from "drizzle-orm/postgres-js";
import {
  resetUserDocuments,
  seedPublishedUser,
  seedUserOutbox,
  seedUserPublications,
  useDocumentsPostgres,
} from "../../support/documents-testkit";

const SUBJECT_IDENTIFIER = "e84250ac-69ec-4a6e-aa10-84cb1dc43ebb";
const REBUILT_AT = new Date("2026-07-31T10:00:00.000Z");

describe("Subject Access PostgreSQL authority", () => {
  const harness = useDocumentsPostgres({ reset: resetUserDocuments });

  test("reports enabled/current only after publishing the matching processed Facts version", async () => {
    await seedAuthorityUser(harness, {
      status: UserStatus.Enable,
      isDelete: false,
    });
    await seedProfileAndDirty(harness, UserDocumentWorkStatus.Processed);
    const queries: Array<{ query: string; params: unknown[] }> = [];
    const db = drizzle({
      client: harness.sql,
      relations,
      logger: { logQuery: (query, params) => queries.push({ query, params }) },
    });
    const publish = mock(async () => ({ status: "published" as const }));
    const authority = createSubjectAccessAuthorityRepository({
      db,
      subjectFactsPublisher: { publish },
    });

    expect(await authority.resolve(SUBJECT_IDENTIFIER)).toEqual({
      accountState: "enabled",
      factsState: "current",
    });
    expect(queries).toEqual([{ query: expect.stringMatching(/limit \$2$/u), params: [SUBJECT_IDENTIFIER, 1] }]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith({
      kind: "document",
      userId: 1,
      subjectIdentifier: SUBJECT_IDENTIFIER,
      schemaVersion: 2,
      sourceVersion: "7",
      publishedAt: publication().publishedAt.toISOString(),
      facts: { profile: { username: "alice", name: "Alice", phone: null }, employments: [] },
    });
  });

  test("keeps an enabled account not-current while its Dirty version is pending", async () => {
    await seedAuthorityUser(harness, {
      status: UserStatus.Enable,
      isDelete: false,
    });
    await seedProfileAndDirty(harness, UserDocumentWorkStatus.Pending);
    const publish = mock(async () => ({ status: "published" as const }));
    const authority = createSubjectAccessAuthorityRepository({
      db: harness.db,
      subjectFactsPublisher: { publish },
    });

    expect(await authority.resolve(SUBJECT_IDENTIFIER)).toEqual({
      accountState: "enabled",
      factsState: "not_current",
    });
    expect(publish).not.toHaveBeenCalled();
  });

  test("only unexpanded direct source changes block an otherwise current account", async () => {
    const { db } = harness;
    const { id, subjectIdentifier } = await seedPublishedUser(db, {}, REBUILT_AT);
    const publish = mock(async () => ({ status: "published" as const }));
    const authority = createSubjectAccessAuthorityRepository({ db, subjectFactsPublisher: { publish } });
    await seedUserOutbox(db, {
      source: { change: { kind: "user", userId: id + 1 } },
    });
    expect(await authority.resolve(subjectIdentifier)).toEqual({ accountState: "enabled", factsState: "current" });
    publish.mockClear();

    await seedUserOutbox(db, {
      source: { change: { kind: "employment", userId: id } },
      status: "failed",
    });
    expect(await authority.resolve(subjectIdentifier)).toEqual({ accountState: "enabled", factsState: "not_current" });
    expect(publish).not.toHaveBeenCalled();

    await db.update(userDocumentOutboxEntries).set({ status: "processed", processedAt: REBUILT_AT });
    expect(await authority.resolve(subjectIdentifier)).toEqual({ accountState: "enabled", factsState: "current" });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  test.each([
    ["disabled", UserStatus.Disable, false],
    ["deleted", UserStatus.Enable, true],
  ])("uses the user table as authority for a %s account", async (_, status, isDelete) => {
    await seedAuthorityUser(harness, { status, isDelete });
    const publish = mock(async () => ({ status: "published" as const }));
    const authority = createSubjectAccessAuthorityRepository({
      db: harness.db,
      subjectFactsPublisher: { publish },
    });

    expect(await authority.resolve(SUBJECT_IDENTIFIER)).toEqual({
      accountState: "disabled",
      factsState: "not_current",
    });
    expect(publish).not.toHaveBeenCalled();
  });
});

async function seedAuthorityUser(
  harness: Pick<DrizzlePostgresTestHarness, "db" | "sql">,
  input: { status: UserStatus; isDelete: boolean },
) {
  await seedUser(harness.db, {
    id: 1,
    subjectIdentifier: SUBJECT_IDENTIFIER,
    username: "alice",
    name: "Alice",
    ...input,
  });
}

async function seedProfileAndDirty(
  harness: Pick<DrizzlePostgresTestHarness, "db" | "sql">,
  dirtyStatus: UserDocumentWorkStatus,
) {
  const base = publication(1, "7");
  await seedUserPublications(harness.db, [
    {
      ...base,
      subjectIdentifier: SUBJECT_IDENTIFIER,
      document: {
        ...base.document,
        subjectIdentifier: SUBJECT_IDENTIFIER,
        username: "alice",
        name: "Alice",
      },
    },
  ]);
  await harness.sql`
    INSERT INTO user_document_rebuild_state (
      user_id,
      version,
      status,
      reason_codes,
      dirty_at,
      processed_at
    )
    VALUES (
      1,
      7,
      ${dirtyStatus},
      ${JSON.stringify([UserDocumentRebuildReason.UserUpdated])}::jsonb,
      ${REBUILT_AT.toISOString()},
      ${dirtyStatus === UserDocumentWorkStatus.Processed ? REBUILT_AT.toISOString() : null}
    )
  `;
}
