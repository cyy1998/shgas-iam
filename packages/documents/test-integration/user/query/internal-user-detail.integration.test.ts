import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { ApiErrorCode } from "@iam/contracts";
import { relations } from "@iam/db/relations";
import { userDocuments } from "@iam/db/schema";
import { userDocumentPublicationValues } from "@iam/documents/testing";
import { drizzle } from "drizzle-orm/postgres-js";
import { publication } from "../../../src/user/__tests__/document-fixture";
import { createInternalUserDocumentQueryRepository } from "../../../src/user/query/internal-user-query.repository";
import { createInternalUserDocumentQueryService } from "../../../src/user/query/internal-user-query.service";
import { createUserDocumentQueryRepository } from "../../../src/user/query/user-document-query.repository";
import { createUserDocumentQueryService } from "../../../src/user/query/user-document-query.service";
import { resetUserDocuments } from "../../support/documents-testkit";
import type { PostgresTestHarness } from "../support/postgres-test-harness";
import { createPostgresTestHarness } from "../support/postgres-test-harness";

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

describe("Internal User Document Detail", () => {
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
    expect(oldSchemaError).toMatchObject({ code: ApiErrorCode.UserNotFound, httpStatus: 404 });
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
      code: ApiErrorCode.UserNotFound,
      httpStatus: 404,
    });
  });
});

function profile(userId: number, schemaVersion: number) {
  return { ...userDocumentPublicationValues(publication(userId)), schemaVersion };
}
