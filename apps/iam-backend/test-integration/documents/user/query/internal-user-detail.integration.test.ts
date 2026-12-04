import { describe, expect, test } from "bun:test";
import { publishUserDocument, userDocumentPublicationValues } from "@backend/documents/core/testing";
import { publication } from "@backend/documents/core/user/__tests__/document-fixture";
import { createInternalUserDocumentQueryRepository } from "@backend/documents/core/user/query/internal-user-query.repository";
import { createInternalUserDocumentQueryService } from "@backend/documents/core/user/query/internal-user-query.service";
import { createUserDocumentQueryRepository } from "@backend/documents/core/user/query/user-document-query.repository";
import { createUserDocumentQueryService } from "@backend/documents/core/user/query/user-document-query.service";
import { relations } from "@backend/platform/db/relations";
import { userDocuments } from "@backend/platform/db/schema/public";
import { seedUser } from "@backend/platform/db/testing/seed";
import { UserStatus, UserType } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import { drizzle } from "drizzle-orm/postgres-js";
import { resetUserDocuments, seedUserPublications, useDocumentsPostgres } from "../../support/documents-testkit";

const harness = useDocumentsPostgres({ reset: resetUserDocuments });
const subject = "5ee46272-9123-4ec3-9d8d-8a7a6ac7f888";

describe("Internal User Document Detail", () => {
  test("directory and narrow login read the same published canonical document", async () => {
    const document = {
      subjectIdentifier: subject,
      username: "alice",
      name: "Published Alice",
      mobile: null,
      wxId: null,
      userType: UserType.Formal,
      status: UserStatus.Pause,
      employments: [],
    };
    await seedUserPublications(harness.db, [
      {
        userId: 1,
        subjectIdentifier: subject,
        schemaVersion: 2,
        sourceVersion: "8",
        publishedAt: new Date(),
        document,
      },
    ]);
    const detail = createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(harness.db),
    });
    const narrow = createUserDocumentQueryService({
      documentRepository: createUserDocumentQueryRepository(harness.db),
    });
    const result = await detail.getDetailByUsername("alice", "internal-only");
    const login = await narrow.getLoginProfileByUserId(1);
    expect(result).toEqual(document);
    expect(login).toEqual({ username: "alice", name: "Published Alice", mobile: null });
  });

  test("publishes a User Document from the current source facts", async () => {
    const { db } = harness;
    await seedUser(db, { id: 1, subjectIdentifier: subject, username: "alice", name: "Current Alice" });

    const published = await publishUserDocument(db, 1);
    const narrow = createUserDocumentQueryService({ documentRepository: createUserDocumentQueryRepository(db) });
    const login = await narrow.getLoginProfileByUserId(1);

    expect(published).toMatchObject({ userId: 1, subjectIdentifier: subject, sourceVersion: "1" });
    expect(login).toEqual({ username: "alice", name: "Current Alice", mobile: null });
  });

  test("login and contact reads consume their published scalar facts without reading the split JSON payload", async () => {
    await harness.db.insert(userDocuments).values([
      {
        ...profile(1, 2),
        mobile: "13800000000",
        publicEmployments: [{}],
        employmentRoles: { global: [[]], clients: {} },
      },
      profile(2, 1),
    ]);
    const service = createUserDocumentQueryService({
      documentRepository: createUserDocumentQueryRepository(harness.db),
    });
    const login = await service.getLoginProfileByUserId(1);
    const mobile = await service.getMobileByUsername("user-1");
    const fullDocumentError = await createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(harness.db),
    })
      .getDetailByUsername("user-1", "internal")
      .catch((error) => error);
    const oldSchemaError = await service.getLoginProfileByUserId(2).catch((error) => error);
    expect(login).toEqual({ username: "user-1", name: "User 1", mobile: "13800000000" });
    expect(mobile).toBe("13800000000");
    expect(fullDocumentError).toMatchObject({ httpStatus: 503 });
    expect(oldSchemaError).toMatchObject({ code: DirectoryErrorCode.UserNotFound, httpStatus: 404 });
  });

  test("narrow reads preserve SQL NULL mobile and detect ambiguous usernames", async () => {
    await harness.db.insert(userDocuments).values(profile(1, 2));
    const service = createUserDocumentQueryService({
      documentRepository: createUserDocumentQueryRepository(harness.db),
    });
    const mobile = await service.getMobileByUsername("user-1");
    expect(mobile).toBeNull();
    await harness.db.insert(userDocuments).values({ ...profile(2, 2), username: "user-1" });
    const ambiguous = await service.getMobileByUsername("user-1").catch((error) => error);
    expect(ambiguous).toBeInstanceOf(Error);
  });

  test("the current username and mobile lookups can use the partial username index in a generic plan", async () => {
    await harness.sql`INSERT INTO user_document
      (user_id, subject_identifier, schema_version, source_version, published_at, search_visible,
       username, name, user_type, status, public_employments, employment_roles, org_path_codes, role_keys)
      SELECT id, gen_random_uuid(), 2, 1, now(), true, 'user-' || id, 'User ' || id, '正式员工', 1,
        '[]'::jsonb, '{"global":[],"clients":{}}'::jsonb, '{}', '{}'
      FROM generate_series(1, 2000) id`;
    await harness.sql`ANALYZE user_document`;
    const statements: Array<{ text: string; params: unknown[] }> = [];
    const db = drizzle({
      client: harness.sql,
      relations,
      logger: { logQuery: (text, params) => statements.push({ text, params }) },
    });
    await createUserDocumentQueryRepository(db).getCurrentMobileByUsername("user-121");
    await createInternalUserDocumentQueryRepository(db).getCurrentByUsername("user-121");
    expect(statements).toHaveLength(2);
    expect(statements[0]?.text).not.toMatch(/custom_attributes|public_employments|employment_roles/u);
    await harness.sql.begin(async (tx) => {
      await tx`SET LOCAL plan_cache_mode = force_generic_plan`;
      for (const { text, params } of statements) {
        const args = params
          .map((param) => {
            if (typeof param === "number" && Number.isSafeInteger(param)) return String(param);
            if (param === "user-121") return "'user-121'";
            throw new Error("Unexpected username lookup parameter");
          })
          .join(", ");
        await tx.unsafe(`PREPARE username_lookup AS ${text}`);
        try {
          const plan = await tx.unsafe(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) EXECUTE username_lookup(${args})`);
          expect(JSON.stringify(plan)).toContain('"Index Name":"user_document_username_idx"');
        } finally {
          await tx`DEALLOCATE username_lookup`;
        }
      }
    });
  });

  test("reads only the strict current Detail by username", async () => {
    await harness.db.insert(userDocuments).values([profile(1, 2), profile(2, 1)]);
    const service = createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(harness.db),
    });

    const current = await service.getDetailByUsername("user-1", "internal");
    const staleError = await service.getDetailByUsername("user-2", "internal").catch((error) => error);

    expect(current).toMatchObject({ username: "user-1", employments: [] });
    expect(staleError).toMatchObject({
      code: DirectoryErrorCode.UserNotFound,
      httpStatus: 404,
    });
  });
});

function profile(userId: number, schemaVersion: number) {
  return { ...userDocumentPublicationValues(publication(userId)), schemaVersion };
}
