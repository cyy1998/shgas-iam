import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import process from "node:process";
import { createOrganizationResponsibilityResolver } from "@backend/directory/assignment-resolution/organization-responsibility";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import {
  createInternalUserDocumentQuery,
  USER_DOCUMENT_SCHEMA_VERSION,
  UserDocumentSearchRequestSchema,
} from "@backend/documents/core/user";
import { publication } from "@backend/documents/core/user/__tests__/document-fixture";
import { and, is, not, or, predicate, within } from "@backend/documents/core/user/__tests__/filter-fixture";
import { createUserDocumentRowRepository } from "@backend/documents/core/user/publication/user-document-row.repository";
import { createUserDocumentBuilder } from "@backend/documents/core/user/worker";
import { searchCollection, searchObject, searchScalar } from "@backend/documents/filter-engine";
import { createSqlFilterEngine } from "@backend/documents/filter-engine/sql";
import { relations } from "@backend/platform/db/relations";
import { userDocuments, users } from "@backend/platform/db/schema/public";
import { CommonErrorCode, UserDocumentSchema, UserStatus, UserType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { captureRejection } from "@iam/test-support/assertions";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { z } from "zod";
import { resetUserDocuments } from "../../support/documents-testkit";
import type { PostgresTestHarness } from "../support/postgres-test-harness";
import { createPostgresTestHarness } from "../support/postgres-test-harness";

const now = new Date("2026-08-22T12:00:00.000Z");
let harness: PostgresTestHarness;

beforeAll(async () => {
  harness = await createPostgresTestHarness();
});

beforeEach(async () => {
  await resetUserDocuments(harness);
});

afterAll(async () => {
  await harness?.close();
});

test("the shared Filter engine compiles caller-defined paths against each supplied JSONB expression", async () => {
  const organizationFields = {
    identifier: searchScalar(z.string(), z.string()),
    chain: searchCollection({ identifier: searchScalar(z.string(), z.string()) }),
  };
  const engine = createSqlFilterEngine(
    searchObject({
      record: searchObject(organizationFields),
      entries: searchCollection({
        code: searchScalar(z.string(), z.string()),
        active: searchScalar(z.boolean(), z.boolean()),
      }),
    }),
  );
  const first = {
    record: { identifier: "child", chain: [{ identifier: "root" }, { identifier: "child" }] },
    entries: [
      { code: "A", active: false },
      { code: "B", active: true },
    ],
  };
  const second = {
    record: { identifier: "root", chain: [{ identifier: "root" }] },
    entries: [{ code: "A", active: true }],
  };
  const filter = engine.filterSchema.parse(
    and(within("record.chain", is("identifier", "root")), within("entries", and(is("code", "A"), is("active", true)))),
  );
  const rows = await harness.db.execute(sql`SELECT
    ${engine.compile(filter, sql`${JSON.stringify(first)}::text::jsonb`)} AS first,
    ${engine.compile(filter, sql`${JSON.stringify(second)}::text::jsonb`)} AS second
  `);
  expect([...rows]).toEqual([{ first: false, second: true }]);
});

describe("User Document User scalar tracer", () => {
  test("publishes scalar facts and preserves exact, normalized and null search semantics", async () => {
    const subject = "5ee46272-9123-4ec3-9d8d-8a7a6ac7f881";
    const wxId = "w".repeat(255);
    const bobMobile = "13800000002";
    const alice = {
      subjectIdentifier: subject,
      username: "alice",
      name: "Alice",
      mobile: null,
      wxId,
      userType: UserType.Formal,
      status: UserStatus.Pause,
    };
    await harness.db.insert(users).values([
      { id: 1, ...alice, orderNum: 10 },
      { id: 2, username: "bob", name: "Bob", mobile: bobMobile, userType: UserType.Informal },
      {
        id: 3,
        username: "carol",
        name: "Carol",
        mobile: "13900000003",
        wxId: "wx-carol",
        userType: UserType.External,
        status: UserStatus.Disable,
      },
    ]);
    const { builder, candidatePersistence, query } = createTracer();
    const publications = await builder.buildMany([1, 2, 3].map((userId) => ({ userId, sourceVersion: "1" })));
    expect(publications[0]).toMatchObject({ userId: 1, schemaVersion: USER_DOCUMENT_SCHEMA_VERSION });
    expect(publications[0]?.document).toEqual({ ...alice, employments: [] });
    await candidatePersistence.upsertMany(publications);

    const full = await query.searchDocuments(
      { select: Object.keys(UserDocumentSchema.shape), filter: is("subjectIdentifier", subject) },
      "internal",
    );
    expect(full.items).toEqual([{ ...alice, employments: [] }]);
    const mobile = predicate("mobile", "in", [bobMobile, bobMobile]);
    expect<unknown>(UserDocumentSearchRequestSchema.parse({ filter: mobile }).filter).toEqual(
      predicate("mobile", "in", [bobMobile]),
    );
    for (const [filter, expected] of [
      [
        and(
          predicate("status", "in", [UserStatus.Pause, UserStatus.Pause, UserStatus.Enable]),
          is("userType", UserType.Formal),
          not(is("mobile", bobMobile)),
        ),
        ["alice"],
      ],
      [or(is("name", "Alice"), is("username", "bob")), ["alice", "bob"]],
      [is("name", "alice"), []],
      [mobile, ["bob"]],
    ] as const) {
      const { items } = await query.searchDocuments({ filter, select: ["username"] }, "internal");
      expect(items.map(({ username }) => username)).toEqual([...expected]);
    }
    const error = await captureRejection(query.searchDocuments({ filter: is("wxId", "w".repeat(129)) }, "internal"));
    expect(error).toMatchObject({
      code: CommonErrorCode.ValidationFailed,
      httpStatus: 422,
      name: "UserDocumentFilterValidationError",
    });
  });

  test("accepts the exact depth, node, child, distinct-value, and string budget boundaries", async () => {
    const { query } = createTracer();
    const boundaryFilters = [
      nestedNot(8),
      filterWithNodeCount64(),
      {
        and: Array.from({ length: 16 }, () => is("username", "alice")),
      },
      predicate(
        "username",
        "in",
        Array.from({ length: 50 }, (_, index) => `user-${index}`),
      ),
      is("name", "n".repeat(128)),
      predicate("username", "in", Array.from({ length: 500 }).fill("alice")),
    ];

    for (const filter of boundaryFilters) {
      const { items: bases } = await query.searchDocuments(
        { select: Object.keys(UserDocumentSchema.shape), filter },
        "internal",
      );
      expect(bases).toEqual([]);
    }
  });

  test("fails search when selection traverses a malformed published container", async () => {
    await harness.db.insert(users).values(
      user({
        id: 1,
        subjectIdentifier: "5ee46272-9123-4ec3-9d8d-8a7a6ac7f881",
        username: "alice",
        name: "Alice",
        mobile: null,
        wxId: null,
        userType: UserType.Formal,
        status: UserStatus.Enable,
      }),
    );
    const { builder, candidatePersistence, query } = createTracer();
    const candidate = await builder.buildOne({ userId: 1, sourceVersion: "1" });
    await candidatePersistence.upsert(candidate!);
    await harness.db
      .update(userDocuments)
      .set({
        publicEmployments: [false],
        employmentRoles: { global: [[]], clients: {} },
      })
      .where(eq(userDocuments.userId, 1));

    const error = await query
      .searchDocuments(
        {
          select: Object.keys(UserDocumentSchema.shape),
          filter: is("username", "alice"),
        },
        "internal",
      )
      .catch((error) => error);
    expect(error).toMatchObject({
      code: DirectoryErrorCode.UserSearchUnavailable,
      httpStatus: 503,
      name: "UserDocumentSearchUnavailableError",
      diagnostic: { failureStage: "integrity", documentId: 1, failurePath: "employments" },
    });
  });

  test("maps a real PostgreSQL statement timeout to one sanitized unavailable error", async () => {
    await harness.db.insert(users).values(
      user({
        id: 1,
        subjectIdentifier: "5ee46272-9123-4ec3-9d8d-8a7a6ac7f880",
        username: "alice",
        name: "Alice",
        mobile: null,
        wxId: null,
        userType: UserType.Formal,
        status: UserStatus.Enable,
      }),
    );
    const { builder, candidatePersistence } = createTracer();
    const candidate = await builder.buildOne({ userId: 1, sourceVersion: "1" });
    await candidatePersistence.upsert(candidate!);

    const timeoutSql = postgres(harness.databaseUrl, {
      connection: {
        application_name: "iam-user-document-timeout-test",
        statement_timeout: 50,
      },
      max: 1,
    });
    const timeoutQuery = createInternalUserDocumentQuery(drizzle({ client: timeoutSql, relations }));
    let releaseLock!: () => void;
    let reportLocked!: () => void;
    const releaseGate = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });
    const locked = new Promise<void>((resolve) => {
      reportLocked = resolve;
    });
    const tableLock = harness.sql.begin(async (tx) => {
      await tx.unsafe("LOCK TABLE user_document IN ACCESS EXCLUSIVE MODE");
      reportLocked();
      await releaseGate;
    });

    await locked;
    try {
      const error = await timeoutQuery
        .searchDocuments(
          {
            select: Object.keys(UserDocumentSchema.shape),
            filter: is("username", "alice"),
          },
          "internal",
        )
        .catch((error) => error);

      expect(error).toMatchObject({
        code: DirectoryErrorCode.UserSearchUnavailable,
        httpStatus: 503,
        name: "UserDocumentSearchUnavailableError",
        message: "用户搜索暂时不可用",
        diagnostic: { failureStage: "query", sqlState: "57014" },
      });
      expect(error).not.toHaveProperty("cause");
      expect(JSON.stringify(error)).not.toContain("statement timeout");

      const detailError = await timeoutQuery.getDetailByUsername("alice", "internal").catch((error: unknown) => error);
      expect(detailError).toMatchObject({
        code: DirectoryErrorCode.UserSearchUnavailable,
        httpStatus: 503,
        name: "InternalUserDocumentSearchUnavailableError",
        message: "用户搜索暂时不可用",
        diagnostic: { failureStage: "query", sqlState: "57014" },
      });
      expect(detailError).not.toHaveProperty("cause");
    } finally {
      releaseLock();
      await tableLock;
      await timeoutSql.end();
    }
  });

  test("returns 500 profiles in user ID order and rejects the 501st match without a partial result", async () => {
    const { candidatePersistence, query } = createTracer();
    const candidates = Array.from({ length: 501 }, (_, index) => {
      const row = publication(index + 1);
      return { ...row, document: { ...row.document, userType: index === 500 ? UserType.External : UserType.Formal } };
    });
    const persisted = await candidatePersistence.upsertMany(candidates);
    expect(persisted).toHaveLength(501);

    const { items: exactLimit } = await query.searchDocuments(
      {
        select: Object.keys(UserDocumentSchema.shape),
        filter: is("userType", UserType.Formal),
      },
      "internal",
    );
    expect(exactLimit.map((base) => base.username)).toEqual(
      Array.from({ length: 500 }, (_, index) => `user-${index + 1}`),
    );

    const error = await query
      .searchDocuments(
        {
          select: Object.keys(UserDocumentSchema.shape),
          filter: predicate("userType", "in", [UserType.Formal, UserType.External]),
        },
        "internal",
      )
      .catch((error) => error);

    expect(error).toMatchObject({
      code: DirectoryErrorCode.UserSearchResultTooLarge,
      httpStatus: 422,
      name: "UserDocumentSearchResultTooLargeError",
    });
  }, 15_000);
});

function createTracer() {
  const builder = createUserDocumentBuilder({
    db: harness.db,
    roleAssignmentResolver: createRoleAssignmentResolver(harness.db),
    responsibilityResolver: createOrganizationResponsibilityResolver(harness.db),
    clock: { nowDate: () => now },
    config: { batchSize: 100 },
  });
  return {
    builder,
    candidatePersistence: createUserDocumentRowRepository(harness.db),
    query: createInternalUserDocumentQuery(harness.db),
  };
}

function user(input: {
  id: number;
  subjectIdentifier: string;
  username: string;
  name: string;
  mobile: string | null;
  wxId: string | null;
  userType: UserType;
  status: UserStatus;
}) {
  return {
    ...input,
    orderNum: input.id * 10,
  };
}

function nestedNot(depth: number): unknown {
  if (depth === 1) return is("username", "alice");
  return not(nestedNot(depth - 1));
}

function filterWithNodeCount64() {
  return {
    and: [15, 15, 15, 14].map((childCount) => ({
      and: Array.from({ length: childCount }, () => is("username", "alice")),
    })),
  };
}
