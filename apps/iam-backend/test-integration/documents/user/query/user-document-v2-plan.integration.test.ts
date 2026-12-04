import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@backend/documents/core/organization";
import { publishUserDocument, seedUserDocumentV2 } from "@backend/documents/core/testing";
import {
  createInternalUserDocumentQueryRepository,
  createInternalUserDocumentQueryService,
} from "@backend/documents/core/user";
import { and, is, not, predicate } from "@backend/documents/core/user/__tests__/filter-fixture";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import {
  compileUserDocumentFilter,
  createUserDocumentQueryRepository,
  createUserDocumentQueryService,
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
} from "@backend/documents/core/user/query";
import { createSubjectAccessAuthorityRepository } from "@backend/documents/core/user/worker";
import type { DbTransaction } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import { createDrizzlePostgresTestHarness, type DrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { OrganizationType, UserStatus, UserType } from "@iam/contracts-core";
import { runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import { sql as querySql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import type { TransactionSql } from "postgres";
import { runInRollback } from "../../support/documents-testkit";

let harness: DrizzlePostgresTestHarness;
let fixture: Awaited<ReturnType<typeof seedUserDocumentV2>>;

beforeAll(async () => {
  harness = await createDrizzlePostgresTestHarness({ client: { onnotice() {} } });
  fixture = await seedUserDocumentV2(harness.db);
  await publishUserDocument(harness.db, fixture.userId, fixture.sourceVersion);
});
afterAll(async () => {
  await harness?.close();
});

const employment = (where: unknown) => ({ exists: { path: "employments", where } });
const roles = (op: "containsAny" | "containsAll", ...value: string[]) => ({ field: "roles", op, value });
const pathCode = (path: string, value: string[]) => ({ exists: { path, where: predicate("code", "in", value) } });
const inValues = (matching: string, count = 50) => [
  ...Array.from({ length: count - 1 }, (_, index) => `unmatched-${index}`),
  matching,
];

function testPublishedUser(name: string, work: (db: DbTransaction) => Promise<void>) {
  test(name, () => runInRollback(harness.db, work));
}

testPublishedUser(
  "role-only selection distinguishes a missing Client bucket from malformed persisted buckets",
  async (db) => {
    const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
    const request = { select: ["employments.roles"], paginate: true, pageSize: 1 };

    const missing = await search.searchDocuments(request, "unassigned");
    expect(missing).toEqual({
      items: [{ employments: [{ roles: ["global:reader"] }, { roles: [] }] }],
      total: 1,
      page: 1,
      pageSize: 1,
    });
    for (const invalid of ["null", "[]", "{}"]) {
      await db.execute(querySql`UPDATE user_document SET employment_roles =
    jsonb_set(employment_roles, ARRAY['clients', 'c:__proto__'], ${invalid}::jsonb)`);
      const failure = await search.searchDocuments(request, "__proto__").catch((error: unknown) => error);
      expect(failure).toMatchObject({
        httpStatus: 503,
        diagnostic: { failureStage: "integrity", documentId: fixture.userId, failurePath: "employments.roles" },
      });
    }
  },
);

testPublishedUser("partial selections reject missing required containers and omit optional attributes", async (db) => {
  const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
  const optional = await search.searchDocuments({ select: ["employments.position.customAttributes"] }, "__proto__");
  expect(optional.items).toEqual([{ employments: [{ position: {} }, { position: {} }] }]);

  await db.execute(querySql`UPDATE user_document SET public_employments = public_employments #- '{0,organization}'`);
  const missing = await search
    .searchDocuments({ select: ["employments.organization.code"] }, "__proto__")
    .catch((error: unknown) => error);
  expect(missing).toMatchObject({
    httpStatus: 503,
    diagnostic: { failureStage: "integrity", failurePath: "employments" },
  });
});

testPublishedUser(
  "whole root attributes distinguish SQL NULL from invalid JSON without trimming valid values",
  async (db) => {
    await db.execute(querySql`ALTER TABLE user_document DROP CONSTRAINT user_document_custom_attributes_check`);
    await db.execute(
      querySql`ALTER TABLE organization_document DROP CONSTRAINT organization_document_custom_attributes_check`,
    );
    await db.execute(querySql`INSERT INTO organization_document
  (organization_id, schema_version, source_version, search_visible, code, name, type, level, status,
    is_virtual, is_entity, path, path_codes)
  VALUES (1, 2, 7, true, 'HOLDER', 'Holder', ${OrganizationType.Department}, 1, 1, false, true,
    '[{"code":"HOLDER","name":"Holder","type":"部门","level":1,"distanceToTarget":0}]', ARRAY['HOLDER'])`);
    const users = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
    const organizations = createOrganizationDocumentQueryService({
      repository: createOrganizationDocumentQueryRepository(db),
    });
    const request = { select: ["customAttributes"], paginate: true, pageSize: 1 };
    for (const [attributes, expected] of [
      [null, {}],
      [
        '{"flag":false,"count":0,"values":[]}',
        {
          customAttributes: { flag: false, count: 0, values: [] as string[] },
        },
      ],
    ] as const) {
      await db.execute(querySql`UPDATE user_document SET custom_attributes = ${attributes}::jsonb`);
      await db.execute(querySql`UPDATE organization_document SET custom_attributes = ${attributes}::jsonb`);
      expect((await users.searchDocuments(request, "__proto__")).items).toEqual([expected]);
      expect((await organizations.search(request)).items).toEqual([expected]);
    }
    for (const invalid of ["null", "{}", "[]"]) {
      await db.execute(querySql`UPDATE user_document SET custom_attributes = ${invalid}::jsonb`);
      await db.execute(querySql`UPDATE organization_document SET custom_attributes = ${invalid}::jsonb`);
      const userFailure = await users.searchDocuments(request, "__proto__").catch((error: unknown) => error);
      const organizationFailure = await organizations.search(request).catch((error: unknown) => error);
      for (const failure of [userFailure, organizationFailure])
        expect(failure).toMatchObject({
          httpStatus: 503,
          diagnostic: { failureStage: "integrity", failurePath: "customAttributes" },
        });
    }
  },
);

testPublishedUser(
  "one publication drives scoped search and totals, strict detail, admission, login and Subject Access",
  async (db) => {
    const { subjectIdentifier, username, userId, sourceVersion, mobile, clientCodes } = fixture;
    const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
    const detail = createInternalUserDocumentQueryService({
      documentRepository: createInternalUserDocumentQueryRepository(db),
    });
    const login = createUserDocumentQueryService({ documentRepository: createUserDocumentQueryRepository(db) });
    const admission = createApplicationAdmissionEvaluator(db);
    const facts = createSubjectAccessAuthorityRepository({
      db,
      subjectFactsPublisher: {
        publish: async (record) => {
          expect(record).toMatchObject({
            sourceVersion,
            facts: {
              profile: { customAttributes: { remote: false } },
              employments: [
                {
                  responsibilities: [
                    { targetOrganization: { customAttributes: { floor: 0 } } },
                    { targetOrganization: { customAttributes: { floor: 2 } } },
                  ],
                },
                { responsibilities: [] },
              ],
            },
          });
          return { status: "published" };
        },
      },
    });

    for (const [index, clientCode] of clientCodes.entries()) {
      const role = `role-${index + 1}`;
      const matches = and(
        employment(roles("containsAll", role, "global:reader")),
        employment({ field: "position.code", op: "in", value: inValues("Z") }),
        employment({
          exists: { path: "responsibilities", where: pathCode("targetOrganization.path", inValues("TARGET-A")) },
        }),
      );
      const result = await search.searchDocuments(
        {
          filter: matches,
          paginate: true,
          pageSize: 1,
          select: [
            "subjectIdentifier",
            "username",
            "name",
            "mobile",
            "wxId",
            "status",
            "userType",
            "employments",
            "employments.roles",
            "customAttributes",
          ],
        },
        clientCode,
      );
      expect(result.total).toBe(1);
      const exact = await detail.getDetailByUsername(username, clientCode);
      expect(result.items).toEqual([exact]);
      expect(exact.employments.map(({ roles }) => roles)).toEqual([
        [role, "global:reader"],
        index === 0 ? ["role-secondary"] : [],
      ]);
      expect(exact.employments[0]?.responsibilities[0]?.targetOrganization).not.toHaveProperty("customAttributes");
      const decision = await admission.evaluate({ clientCode, subjectIdentifier, filter: matches });
      expect(decision).toBe("match");
      const anotherClient = await admission.evaluate({ clientCode: "unassigned", subjectIdentifier, filter: matches });
      expect(anotherClient).toBe("no-match");
    }
    expect(await login.getLoginProfileByUserId(userId)).toEqual({ username, name: "Split User", mobile });
    expect(await login.getMobileByUsername(username)).toBe(mobile);
    expect(await facts.resolve(subjectIdentifier)).toEqual({ accountState: "enabled", factsState: "current" });

    const clientCode = clientCodes[0];
    for (const [filter, expected] of [
      [employment(roles("containsAll", "role-1", "role-secondary")), false],
      [and(employment(roles("containsAny", "role-1")), employment(roles("containsAny", "role-secondary"))), true],
    ] as const) {
      const result = await search.searchDocuments(
        { filter, paginate: true, pageSize: 1, select: ["username"] },
        clientCode,
      );
      expect(result.total).toBe(expected ? 1 : 0);
      expect(result.items).toEqual(expected ? [{ username }] : []);
      expect(await admission.evaluate({ clientCode, subjectIdentifier, filter })).toBe(expected ? "match" : "no-match");
    }

    await db.execute(querySql`UPDATE user_document SET role_keys = '{}'`);
    const drifted = await admission.evaluate({
      clientCode: clientCodes[0],
      subjectIdentifier,
      filter: employment(roles("containsAny", "role-1")),
    });
    expect(drifted).toBe("match");
    const strict = await detail.getDetailByUsername(username, clientCode).catch((error: unknown) => error);
    expect(strict).toMatchObject({ httpStatus: 503 });
    await db.execute(querySql`UPDATE user_document SET employment_roles = jsonb_set(employment_roles,
  ARRAY['clients', 'c:__proto__'], '[]'::jsonb)`);
    const corrupted = await admission.evaluate({
      clientCode,
      subjectIdentifier,
      filter: employment(roles("containsAny", "role-1")),
    });
    expect(corrupted).toBe("unavailable");
  },
);

testPublishedUser(
  "scalar and nested conditions preserve literal Unicode and two-valued null and UUID semantics",
  async (db) => {
    const { subjectIdentifier } = fixture;
    const value = 'literal \\u0000 "\\ \t 🚀 �';
    const username = "x".repeat(64);
    await db.execute(querySql`UPDATE user_document SET username = ${username}, name = ${value},
  public_employments = jsonb_set(public_employments, '{0,position,name}', to_jsonb(${value}::text))`);
    const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
    const invalid = ["\0", "\ud800"];
    const cases: [unknown, number][] = [
      [predicate("username", "in", [`${username}x`]), 0],
      [is("name", value), 1],
      [predicate("name", "in", [...invalid, value]), 1],
      [is("subjectIdentifier", subjectIdentifier.toUpperCase()), 0],
      [predicate("subjectIdentifier", "in", [subjectIdentifier.toUpperCase(), subjectIdentifier]), 1],
      [not(predicate("wxId", "in", ["missing"])), 1],
      [not(predicate("mobile", "in", ["missing"])), 1],
      [employment(predicate("position.name", "in", [...invalid, value])), 1],
      [employment(roles("containsAny", ...invalid, "role-1")), 1],
      [employment(roles("containsAll", ...invalid, "role-1")), 0],
      [employment(not(roles("containsAll", ...invalid, "role-1"))), 1],
      [not(employment(roles("containsAny", ...invalid))), 1],
    ];
    for (const invalidValue of invalid) {
      cases.push(
        [is("name", invalidValue), 0],
        [not(is("name", invalidValue)), 1],
        [employment(is("position.name", invalidValue)), 0],
      );
    }
    for (const [filter, expected] of cases) {
      const result = await search.searchDocuments({ filter, select: ["username"] }, "__proto__");
      expect({ filter, total: result.total }).toEqual({ filter, total: expected });
    }
  },
);

test("50 username values compile to one scalar membership predicate", () => {
  const values = Array.from({ length: 50 }, (_, index) => `user-${index}`);
  const query = new PgDialect().sqlToQuery(compileUserDocumentFilter(predicate("username", "in", values), "__proto__"));
  expect(query.sql).toContain('"user_document"."username" = ANY(');
  expect(query.sql).not.toMatch(/jsonb|varchar\(|lateral/i);
  expect(query.params).toEqual(values);
});

type Statement = { text: string; parameters: unknown[] };
type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Subplan Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  Output?: string[];
  Plans?: PlanNode[];
};

const modes = ["force_custom_plan", "force_generic_plan"] as const;

function observeSearch(harness: DrizzlePostgresTestHarness) {
  const statements: Statement[] = [];
  const db = drizzle({
    client: harness.sql,
    relations,
    logger: {
      logQuery(text, parameters) {
        statements.push({ text, parameters });
      },
    },
  });
  const service = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
  const organizations = createOrganizationDocumentQueryService({
    repository: createOrganizationDocumentQueryRepository(db),
  });
  return { statements, organizations, search: (request: unknown) => service.searchDocuments(request, "bench") };
}

function nodes(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(nodes)];
}

function literal(parameter: unknown) {
  if (typeof parameter === "number" && Number.isSafeInteger(parameter)) return String(parameter);
  if (typeof parameter === "string") return `E'${parameter.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;
  throw new Error("Unexpected plan parameter");
}

async function explain(tx: TransactionSql, statement: Statement, mode: (typeof modes)[number]) {
  await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
  await tx.unsafe(`PREPARE directory_plan AS ${statement.text}`);
  try {
    const params = statement.parameters.length ? `(${statement.parameters.map(literal).join(", ")})` : "";
    const [result] = await tx.unsafe<{ "QUERY PLAN": [{ Plan: PlanNode }] }[]>(
      `EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) EXECUTE directory_plan${params}`,
    );
    if (!result) throw new Error("Missing directory plan");
    return result["QUERY PLAN"][0];
  } finally {
    await tx`DEALLOCATE directory_plan`;
  }
}

test("selects only projected columns and uses B-tree and single-scan GIN candidates in both plan modes", () =>
  runWithOwnedTestResources(async ({ registerCleanup }) => {
    const harness = await createDrizzlePostgresTestHarness();
    registerCleanup(harness.close);
    await seedPlanRows(harness);
    const { statements, search, organizations } = observeSearch(harness);
    const paginate = { paginate: true, pageSize: 2 };
    const identity = await search({
      ...paginate,
      filter: is("username", "user-200"),
      sort: [{ field: "mobile", direction: "desc" }],
    });
    const attrs = await search({
      ...paginate,
      filter: is("username", "user-200"),
      select: ["customAttributes"],
    });
    const works = await search({
      ...paginate,
      filter: employment(pathCode("organization.path", ["RARE"])),
      select: [
        "employments.isPrimary",
        "employments.organization",
        "employments.position",
        "employments.responsibilities",
      ],
    });
    const scoped = await search({
      ...paginate,
      select: ["employments.roles"],
      filter: and(
        employment(roles("containsAll", "rare-role", "global:reader")),
        employment(roles("containsAny", "rare-role")),
      ),
    });
    const nested = await search({
      ...paginate,
      filter: employment(predicate("position.code", "in", inValues("RARE-POS"))),
    });
    const orgs = await organizations.search({ ...paginate, filter: pathCode("path", ["RARE"]), select: ["code"] });
    expect(orgs.total).toBe(6);
    expect(identity.total).toBe(1);
    expect(attrs.items).toEqual([{ customAttributes: { remote: false } }]);
    expect(works.total).toBe(6);
    expect(scoped.total).toBe(6);
    expect(scoped.items[0]).toEqual({ employments: [{ roles: ["rare-role", "global:reader"] }] });
    expect(nested.total).toBe(6);
    const [identitySql, attrsSql, worksSql, scopedSql, nestedSql, organizationsSql] = statements;
    if (!identitySql || !attrsSql || !worksSql || !scopedSql || !nestedSql || !organizationsSql)
      throw new Error("Missing repository SQL");
    expect(identitySql.text).not.toMatch(/public_employments|employment_roles|custom_attributes/u);
    expect(attrsSql.text).toContain("custom_attributes");
    expect(attrsSql.text).not.toMatch(/public_employments|employment_roles/u);
    expect(worksSql.text).not.toContain("employment_roles");
    expect(scopedSql.text).not.toContain("public_employments");
    const jsonpath = nestedSql.parameters.find((value) => typeof value === "string" && value.startsWith("lax $"));
    expect(nestedSql.text).toContain("@?");
    expect(typeof jsonpath === "string" && jsonpath.match(/@ == /gu)).toHaveLength(50);
    const { sql } = harness;
    const ginQueries = [
      { index: "user_document_org_path_codes_gin_idx", statement: worksSql },
      { index: "user_document_role_keys_gin_idx", statement: scopedSql },
      { index: "organization_document_path_codes_gin_idx", statement: organizationsSql },
    ];
    await sql.begin(async (tx) => {
      for (const mode of modes) {
        const identityNodes = nodes((await explain(tx, identitySql, mode)).Plan);
        expect(identityNodes).toContainEqual(expect.objectContaining({ "Index Name": "user_document_username_idx" }));
        const matching = identityNodes.find((node) => node["Subplan Name"] === "CTE matching");
        expect(matching?.Output?.map((name) => name.split(".").at(-1))).toEqual(["user_id", "mobile"]);
        for (const { statement, index } of ginQueries) {
          const plan = await explain(tx, statement, mode);
          const scans = nodes(plan.Plan).filter((node) => node["Index Name"] === index);
          expect(scans).toEqual([
            expect.objectContaining({
              "Node Type": "Bitmap Index Scan",
              "Actual Rows": 6,
            }),
          ]);
          if (statement !== scopedSql) continue;
          const rolePlan = nodes(plan.Plan);
          const slotProducers = rolePlan.filter((node) => node["Subplan Name"] === "CTE user_role_slots");
          expect(slotProducers).toHaveLength(1);
          expect(slotProducers[0]).toMatchObject({ "Actual Loops": 6, "Actual Rows": 1 });
          expect(slotProducers[0]?.Output?.join(" ")).toMatch(/employment_roles.*global.*employment_roles.*clients/u);
          for (const loop of rolePlan.filter((node) => node["Node Type"] === "Function Scan")) {
            expect(JSON.stringify(loop)).not.toContain("employment_roles");
          }
        }
      }
    });
  }));

async function seedPlanRows(harness: DrizzlePostgresTestHarness) {
  const { sql } = harness;
  await sql`INSERT INTO organization_document
    (organization_id, schema_version, source_version, search_visible, code, name, type, level,
      status, is_virtual, is_entity, path, custom_attributes, path_codes)
    SELECT id, 2, 1, true, facts.code, facts.name, ${OrganizationType.Department}, 5, 1, false, true,
      (SELECT jsonb_agg(jsonb_build_object(
        'code', node.code, 'name', CASE WHEN depth = 5 THEN facts.name ELSE 'Ancestor ' || depth END,
        'type', ${OrganizationType.Department}::text, 'level', depth, 'distanceToTarget', 5 - depth
      ) ORDER BY depth)
      FROM unnest(facts.path_codes) WITH ORDINALITY AS node(code, depth)),
      jsonb_build_object('floor', id % 10, 'label', facts.name, 'active', false), facts.path_codes
    FROM generate_series(1, 600) AS id
    CROSS JOIN LATERAL (SELECT 'ORG-' || id AS code, 'Organization ' || id || ' ' || md5(id::text) AS name,
      ARRAY[CASE WHEN id % 100 = 0 THEN 'RARE' ELSE 'ROOT' END, 'DIV', 'DEPT', 'TEAM', 'ORG-' || id] AS path_codes) AS facts`;
  await sql`INSERT INTO user_document
    (user_id, subject_identifier, schema_version, source_version, published_at, search_visible, username,
      name, user_type, status, custom_attributes, public_employments, employment_roles,
      org_path_codes, role_keys)
    SELECT organization_id, gen_random_uuid(), 2, 1, now(), true, 'user-' || organization_id,
      'User ' || organization_id, ${UserType.Formal}, ${UserStatus.Enable}, '{"remote":false}',
      jsonb_build_array(jsonb_build_object(
        'isPrimary', true,
        'organization', jsonb_build_object('code', code, 'name', name, 'type', type, 'path', path, 'customAttributes', custom_attributes),
        'position', jsonb_build_object('code', CASE WHEN organization_id % 100 = 0 THEN 'RARE-POS' ELSE 'POSITION-' || organization_id END,
          'name', 'Position ' || organization_id, 'customAttributes', jsonb_build_object('grade', organization_id % 10, 'label', md5(code))),
        'responsibilities', '[]'::jsonb)),
      jsonb_build_object('global', '[["global:reader"]]'::jsonb,
        'clients', jsonb_build_object('c:bench', jsonb_build_array(jsonb_build_array(roles.client_role)))),
      path_codes, ARRAY['c:5:bench:' || roles.client_role, 'g:global:reader']
    FROM organization_document
    CROSS JOIN LATERAL (SELECT CASE WHEN organization_id % 100 = 0 THEN 'rare-role' ELSE 'common-role' END AS client_role) AS roles WHERE search_visible`;
  await sql`ANALYZE user_document`;
  await sql`ANALYZE organization_document`;
}
