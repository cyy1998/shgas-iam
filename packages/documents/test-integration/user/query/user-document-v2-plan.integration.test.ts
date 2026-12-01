import { expect, test } from "bun:test";
import { OrganizationType, RoleAssignmentTargetType, UserStatus, UserType } from "@iam/contracts";
import { relations } from "@iam/db/relations";
import { UserDocumentRebuildReason } from "@iam/db/schema";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "@iam/documents/organization";
import { createOrganizationDocumentProcessor } from "@iam/documents/organization/worker";
import { publishUserDocument, seedUserDocumentV2 } from "@iam/documents/testing";
import { createInternalUserDocumentQueryRepository, createInternalUserDocumentQueryService } from "@iam/documents/user";
import { createApplicationAdmissionEvaluator } from "@iam/documents/user/admission";
import { createUserDocumentUpdateProcessor } from "@iam/documents/user/maintenance";
import {
  compileUserDocumentFilter,
  createUserDocumentQueryRepository,
  createUserDocumentQueryService,
  createUserDocumentSearchRepository,
  createUserDocumentSearchService,
} from "@iam/documents/user/query";
import {
  createCurrentUserDocumentProjectionBundle,
  createSubjectAccessAuthorityRepository,
} from "@iam/documents/user/worker";
import { sql as querySql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import type { TransactionSql } from "postgres";

const getHarness = useDrizzlePostgresTestHarness({ client: { onnotice() {} } });

test("role-only selection distinguishes a missing Client bucket from malformed persisted buckets", async () => {
  const { db, sql } = getHarness();
  const fixture = await seedUserDocumentV2(db);
  await publishUserDocument(db, fixture.userId, fixture.sourceVersion);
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
    await sql`UPDATE user_document SET employment_roles =
      jsonb_set(employment_roles, ARRAY['clients', 'c:__proto__'], ${invalid}::jsonb)`;
    const failure = await search.searchDocuments(request, "__proto__").catch((error: unknown) => error);
    expect(failure).toMatchObject({
      httpStatus: 503,
      diagnostic: { failureStage: "integrity", documentId: fixture.userId, failurePath: "employments.roles" },
    });
  }
});

test("partial selections reject missing required containers and omit optional attributes", async () => {
  const { db, sql } = getHarness();
  const { userId, sourceVersion } = await seedUserDocumentV2(db);
  await publishUserDocument(db, userId, sourceVersion);
  const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
  const optional = await search.searchDocuments({ select: ["employments.position.customAttributes"] }, "__proto__");
  expect(optional.items).toEqual([{ employments: [{ position: {} }, { position: {} }] }]);

  await sql`UPDATE user_document SET public_employments = public_employments #- '{0,organization}'`;
  const missing = await search
    .searchDocuments({ select: ["employments.organization.code"] }, "__proto__")
    .catch((error: unknown) => error);
  expect(missing).toMatchObject({
    httpStatus: 503,
    diagnostic: { failureStage: "integrity", failurePath: "employments" },
  });
});

test("whole root attributes distinguish SQL NULL from invalid JSON without trimming valid values", async () => {
  const { db } = getHarness();
  const { userId, sourceVersion } = await seedUserDocumentV2(db);
  await publishUserDocument(db, userId, sourceVersion);
  const rollback = new Error("Restore test constraints");
  try {
    await db.transaction(async (tx) => {
      await tx.execute(querySql`ALTER TABLE user_document DROP CONSTRAINT user_document_custom_attributes_check`);
      await tx.execute(
        querySql`ALTER TABLE organization_document DROP CONSTRAINT organization_document_custom_attributes_check`,
      );
      await tx.execute(querySql`INSERT INTO organization_document
        (organization_id, schema_version, source_version, search_visible, code, name, type, level, status,
          is_virtual, is_entity, path, path_codes)
        VALUES (1, 2, 7, true, 'HOLDER', 'Holder', ${OrganizationType.Department}, 1, 1, false, true,
          '[{"code":"HOLDER","name":"Holder","type":"部门","level":1,"distanceToTarget":0}]', ARRAY['HOLDER'])`);
      const users = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(tx) });
      const organizations = createOrganizationDocumentQueryService({
        repository: createOrganizationDocumentQueryRepository(tx),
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
        await tx.execute(querySql`UPDATE user_document SET custom_attributes = ${attributes}::jsonb`);
        await tx.execute(querySql`UPDATE organization_document SET custom_attributes = ${attributes}::jsonb`);
        expect((await users.searchDocuments(request, "__proto__")).items).toEqual([expected]);
        expect((await organizations.search(request)).items).toEqual([expected]);
      }
      for (const invalid of ["null", "{}", "[]"]) {
        await tx.execute(querySql`UPDATE user_document SET custom_attributes = ${invalid}::jsonb`);
        await tx.execute(querySql`UPDATE organization_document SET custom_attributes = ${invalid}::jsonb`);
        const userFailure = await users.searchDocuments(request, "__proto__").catch((error: unknown) => error);
        const organizationFailure = await organizations.search(request).catch((error: unknown) => error);
        for (const failure of [userFailure, organizationFailure])
          expect(failure).toMatchObject({
            httpStatus: 503,
            diagnostic: { failureStage: "integrity", failurePath: "customAttributes" },
          });
      }
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
});

test("50 username values compile to one scalar membership predicate", () => {
  const values = Array.from({ length: 50 }, (_, index) => `user-${index}`);
  const query = new PgDialect().sqlToQuery(
    compileUserDocumentFilter({ field: "username", op: "in", value: values }, "__proto__"),
  );
  expect(query.sql).toContain('"user_document"."username" = ANY(');
  expect(query.sql).not.toMatch(/jsonb|varchar\(|lateral/i);
  expect(query.params).toEqual(values);
});

const employment = (where: unknown) => ({ exists: { path: "employments", where } });
const roles = (op: "containsAny" | "containsAll", ...value: string[]) => ({ field: "roles", op, value });
const pathCode = (path: string, value: string[]) => ({ exists: { path, where: { field: "code", op: "in", value } } });
const inValues = (matching: string, count = 50) => [
  ...Array.from({ length: count - 1 }, (_, index) => `unmatched-${index}`),
  matching,
];

test("one publication drives scoped search and totals, strict detail, admission, login and Subject Access", async () => {
  const { db, sql } = getHarness();
  const fixture = await seedUserDocumentV2(db);
  const { subjectIdentifier, username, userId, sourceVersion, mobile, clientCodes } = fixture;
  await publishUserDocument(db, userId, sourceVersion);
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
    const matches = {
      and: [
        employment(roles("containsAll", role, "global:reader")),
        employment({ field: "position.code", op: "in", value: inValues("Z") }),
        employment({
          exists: { path: "responsibilities", where: pathCode("targetOrganization.path", inValues("TARGET-A")) },
        }),
      ],
    };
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
    [{ and: [employment(roles("containsAny", "role-1")), employment(roles("containsAny", "role-secondary"))] }, true],
  ] as const) {
    const result = await search.searchDocuments(
      { filter, paginate: true, pageSize: 1, select: ["username"] },
      clientCode,
    );
    expect(result.total).toBe(expected ? 1 : 0);
    expect(result.items).toEqual(expected ? [{ username }] : []);
    expect(await admission.evaluate({ clientCode, subjectIdentifier, filter })).toBe(expected ? "match" : "no-match");
  }

  // Derivative drift is detected by strict detail without affecting admission.
  await sql`UPDATE user_document SET role_keys = '{}'`;
  const drifted = await admission.evaluate({
    clientCode: clientCodes[0],
    subjectIdentifier,
    filter: employment(roles("containsAny", "role-1")),
  });
  expect(drifted).toBe("match");
  const strict = await detail.getDetailByUsername(username, clientCode).catch((error: unknown) => error);
  expect(strict).toMatchObject({ httpStatus: 503 });
  await sql`UPDATE user_document SET employment_roles = jsonb_set(employment_roles,
    ARRAY['clients', 'c:__proto__'], '[]'::jsonb)`;
  const corrupted = await admission.evaluate({
    clientCode,
    subjectIdentifier,
    filter: employment(roles("containsAny", "role-1")),
  });
  expect(corrupted).toBe("unavailable");
});

test("scalar and nested conditions preserve literal Unicode and two-valued null and UUID semantics", async () => {
  const { db, sql } = getHarness();
  const { userId, sourceVersion, subjectIdentifier } = await seedUserDocumentV2(db);
  await publishUserDocument(db, userId, sourceVersion);
  const value = 'literal \\u0000 "\\ \t 🚀 �';
  const username = "x".repeat(64);
  await sql`UPDATE user_document SET username = ${username}, name = ${value},
    public_employments = jsonb_set(public_employments, '{0,position,name}', to_jsonb(${value}::text))`;
  const search = createUserDocumentSearchService({ documentRepository: createUserDocumentSearchRepository(db) });
  const invalid = ["\0", "\ud800"];
  const cases: [unknown, number][] = [
    [{ field: "username", op: "in", value: [`${username}x`] }, 0],
    [{ field: "name", op: "eq", value }, 1],
    [{ field: "name", op: "in", value: [...invalid, value] }, 1],
    [{ field: "subjectIdentifier", op: "eq", value: subjectIdentifier.toUpperCase() }, 0],
    [{ field: "subjectIdentifier", op: "in", value: [subjectIdentifier.toUpperCase(), subjectIdentifier] }, 1],
    [{ not: { field: "wxId", op: "in", value: ["missing"] } }, 1],
    [{ not: { field: "mobile", op: "in", value: ["missing"] } }, 1],
    [employment({ field: "position.name", op: "in", value: [...invalid, value] }), 1],
    [employment(roles("containsAny", ...invalid, "role-1")), 1],
    [employment(roles("containsAll", ...invalid, "role-1")), 0],
    [employment({ not: roles("containsAll", ...invalid, "role-1") }), 1],
    [{ not: employment(roles("containsAny", ...invalid)) }, 1],
  ];
  for (const invalidValue of invalid) {
    cases.push(
      [{ field: "name", op: "eq", value: invalidValue }, 0],
      [{ not: { field: "name", op: "eq", value: invalidValue } }, 1],
      [employment({ field: "position.name", op: "eq", value: invalidValue }), 0],
    );
  }
  for (const [filter, expected] of cases) {
    const result = await search.searchDocuments({ filter, select: ["username"] }, "__proto__");
    expect({ filter, total: result.total }).toEqual({ filter, total: expected });
  }
});

type Statement = { text: string; parameters: unknown[] };
type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Subplan Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Output?: string[];
  Plans?: PlanNode[];
};

const modes = ["force_custom_plan", "force_generic_plan"] as const;

function observeSearch() {
  const statements: Statement[] = [];
  const db = drizzle({
    client: getHarness().sql,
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
    const [result] = await tx.unsafe<{ "QUERY PLAN": [{ Plan: PlanNode; "Execution Time": number }] }[]>(
      `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) EXECUTE directory_plan${params}`,
    );
    if (!result) throw new Error("Missing directory plan");
    return result["QUERY PLAN"][0];
  } finally {
    await tx`DEALLOCATE directory_plan`;
  }
}

test("selects only projected columns and uses B-tree and single-scan GIN candidates in both plan modes", async () => {
  const ordinary = await fillCapacityTables();
  const { statements, search, organizations } = observeSearch();
  const paginate = { paginate: true, pageSize: 2 };
  const identity = await search({
    ...paginate,
    filter: { field: "username", op: "eq", value: "user-2000" },
    sort: [{ field: "mobile", direction: "desc" }],
  });
  const attrs = await search({
    ...paginate,
    filter: { field: "username", op: "eq", value: "user-2000" },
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
    filter: {
      and: [
        employment(roles("containsAll", "rare-role", "global:reader")),
        employment(roles("containsAny", "rare-role")),
      ],
    },
  });
  const nested = await search({
    ...paginate,
    filter: employment({ field: "position.code", op: "in", value: inValues("RARE-POS") }),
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
  expect(typeof jsonpath === "string" && jsonpath.match(/@ == /gu)).toHaveLength(50);
  const { sql } = getHarness();
  const ginQueries = [
    { index: "user_document_org_path_codes_gin_idx", statement: worksSql },
    { index: "user_document_role_keys_gin_idx", statement: scopedSql },
    { index: "user_document_public_employments_gin_idx", statement: nestedSql },
    { index: "organization_document_path_codes_gin_idx", statement: organizationsSql },
  ];
  const ordinaryPlans = await sql.begin(async (tx) => {
    const plans = [];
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
            ...(statement === nestedSql ? { "Index Cond": expect.stringContaining("@?") } : {}),
          }),
        ]);
        plans.push(planCosts(index, mode, plan));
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
    return plans;
  });
  const ordinarySizes = await ginSizes();
  await sql`TRUNCATE user_document, organization_document`;
  await setCapacityGin("partial");
  const partial = await fillCapacityTables();
  const partialSizes = await ginSizes();
  const partialPlans = await sql.begin(async (tx) => {
    const plans = [];
    for (const mode of modes) {
      for (const { statement, index } of ginQueries) {
        const plan = await explain(tx, statement, mode);
        expect(nodes(plan.Plan)).toContainEqual(
          expect.objectContaining({
            "Index Name": index,
            "Actual Rows": 6,
          }),
        );
        plans.push(planCosts(index, mode, plan));
      }
    }
    return plans;
  });
  expect(ordinarySizes).toHaveLength(4);
  expect(partialSizes.map(({ name }) => name)).toEqual(ordinarySizes.map(({ name }) => name));
  console.info(
    "Directory v2 logged batch capacity",
    JSON.stringify({
      postgres: (await sql`SHOW server_version`)[0]?.server_version,
      liveRowsPerTable: 12000,
      tombstonesPerTable: 36000,
      ordinary: { publication: ordinary, gin: ordinarySizes, search: ordinaryPlans },
      partial: { publication: partial, gin: partialSizes, search: partialPlans },
    }),
  );
}, 25_000);

function planCosts(index: string, mode: (typeof modes)[number], plan: Awaited<ReturnType<typeof explain>>) {
  return {
    index,
    mode,
    elapsedMs: plan["Execution Time"],
    sharedBuffers: plan.Plan["Shared Hit Blocks"] + plan.Plan["Shared Read Blocks"],
  };
}

async function ginSizes() {
  const { sql } = getHarness();
  return await sql<{ name: string; bytes: number }[]>`
    SELECT indexrelid::regclass::text AS name, pg_relation_size(indexrelid)::int AS bytes
    FROM pg_index
    JOIN pg_class ON pg_class.oid = indexrelid
    JOIN pg_am ON pg_am.oid = pg_class.relam
    WHERE indrelid IN ('user_document'::regclass, 'organization_document'::regclass)
      AND pg_am.amname = 'gin'
    ORDER BY name`;
}

async function measurePublication(write: () => Promise<void>) {
  const { sql } = getHarness();
  const [before] = await sql<{ lsn: string }[]>`SELECT pg_current_wal_lsn()::text AS lsn`;
  if (!before) throw new Error("Missing starting WAL LSN");
  const started = performance.now();
  await write();
  const elapsedMs = Math.round(performance.now() - started);
  const [after] = await sql<{ walBytes: number }[]>`
    SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), ${before.lsn}::pg_lsn)::int AS "walBytes"`;
  if (!after) throw new Error("Missing WAL measurement");
  expect(after.walBytes).toBeGreaterThan(0);
  return { elapsedMs, walBytes: after.walBytes };
}

async function setCapacityGin(kind: "ordinary" | "partial") {
  const { sql } = getHarness();
  await sql`DROP INDEX user_document_org_path_codes_gin_idx, user_document_role_keys_gin_idx,
    user_document_public_employments_gin_idx, organization_document_path_codes_gin_idx`;
  const predicate = kind === "partial" ? " WHERE search_visible" : "";
  for (const [name, table, column] of [
    ["user_document_org_path_codes_gin_idx", "user_document", "org_path_codes"],
    ["user_document_role_keys_gin_idx", "user_document", "role_keys"],
    ["user_document_public_employments_gin_idx", "user_document", "public_employments jsonb_path_ops"],
    ["organization_document_path_codes_gin_idx", "organization_document", "path_codes"],
  ]) {
    await sql.unsafe(`CREATE INDEX ${name} ON ${table} USING gin (${column})${predicate}`);
  }
}

test("measures real worker batches updating migrated User and Organization Document rows", async () => {
  const { db, sql } = getHarness();
  const liveRows = 400;
  const totalRows = 1600;
  const batchSize = 100;
  // Four shared ancestors and one leaf per user. Deleted source rows remain in the inventory.
  await sql`INSERT INTO organization (id, org_code, org_name, parent_id, path, level, org_type, custom_attributes, is_delete)
    SELECT id, 'ORG-' || id, 'Organization ' || id || ' ' || repeat(md5(id::text), 6),
      CASE WHEN id = 1 THEN -1 ELSE least(id - 1, 4) END,
      '/' || array_to_string(ARRAY(SELECT generate_series(1, least(id, 4))), '/')
        || CASE WHEN id > 4 THEN '/' || id ELSE '' END,
      least(id, 5), ${OrganizationType.Department}, jsonb_build_object('floor', id % 10), id > ${liveRows + 4}
    FROM generate_series(1, ${totalRows + 4}) AS id`;
  await sql`INSERT INTO organization_closure (ancestor_id, descendant_id, depth)
    SELECT ancestor, id, least(id, 5) - ancestor
    FROM generate_series(1, ${liveRows + 4}) AS id CROSS JOIN LATERAL generate_series(1, least(id - 1, 4)) AS ancestor
    UNION ALL SELECT id, id, 0 FROM generate_series(1, ${liveRows + 4}) AS id`;
  await sql`INSERT INTO custom_attribute_definition (entity_type, code, value_type, display_name)
    VALUES ('organization', 'floor', 'number', 'Floor'), ('position', 'grade', 'number', 'Grade')`;
  await sql`INSERT INTO position (id, post_code, post_name, custom_attributes)
    VALUES (1, 'BENCH-POS', 'Benchmark position', '{"grade":5}')`;
  await sql`INSERT INTO "user" (id, subject_identifier, username, name, is_delete)
    SELECT id, gen_random_uuid(), 'bench-' || id, 'User ' || id, id > ${liveRows}
    FROM generate_series(1, ${totalRows}) AS id`;
  await sql`INSERT INTO employment (id, user_id, dept_id, pos_id, is_primary)
    SELECT id, id, id + 4, 1, true FROM generate_series(1, ${liveRows}) AS id`;
  await sql`INSERT INTO client (id, client_code, client_name, client_secret, ext_attributes)
    VALUES (1, 'bench', 'Bench', 'test-only', '{}')`;
  await sql`INSERT INTO role (id, role_code, role_name, client_id) VALUES (1, 'reader', 'Reader', 1)`;
  await sql`INSERT INTO role_assignment (role_id, target_type, target_id)
    SELECT 1, ${RoleAssignmentTargetType.Employment}, id FROM generate_series(1, ${liveRows}) AS id`;

  const unusedQueue = async () => {
    throw new Error("Publication should consume the registered batch directly");
  };
  const organizationWorker = createOrganizationDocumentProcessor({
    db,
    jobProducer: { enqueueOutboxEntries: unusedQueue, enqueueRebuilds: unusedQueue },
  });
  const userWorker = createUserDocumentUpdateProcessor({
    db,
    batchSize,
    projection: createCurrentUserDocumentProjectionBundle(),
    clock: { nowDate: () => new Date() },
    logger: { warn() {} },
    jobProducer: { enqueueOutboxEntries: unusedQueue, enqueueRebuildJobs: unusedQueue },
    subjectFactsPublisher: { publish: async () => ({ status: "published" }) },
    subjectAccessRepair: { repairSubject: async () => ({ status: "stable" }) },
  });

  async function run(kind: "ordinary" | "partial") {
    await sql`TRUNCATE user_document, organization_document, user_document_rebuild_state, organization_document_rebuild_state`;
    await setCapacityGin(kind);
    await sql`INSERT INTO organization_document (organization_id, schema_version, source_version, search_visible)
      SELECT id, 1, 7, false FROM organization`;
    await sql`INSERT INTO user_document (user_id, subject_identifier, schema_version, source_version, published_at, search_visible)
      SELECT id, subject_identifier, 1, 7, now(), false FROM "user"`;
    await sql`INSERT INTO organization_document_rebuild_state (organization_id, version) SELECT id, 8 FROM organization`;
    await sql`INSERT INTO user_document_rebuild_state (user_id, version) SELECT id, 8 FROM "user"`;

    const organization = await measurePublication(async () => {
      const result = await organizationWorker.processRebuildBatch(
        Array.from({ length: totalRows + 4 }, (_, index) => ({ organizationId: index + 1, version: "8" })),
        batchSize,
      );
      expect(result).toEqual({ rebuilt: totalRows + 4, skipped: 0, stale: 0 });
    });
    const user = await measurePublication(async () => {
      for (let offset = 0; offset < totalRows; offset += batchSize) {
        const result = await userWorker.processBatch(
          Array.from({ length: batchSize }, (_, index) => ({
            userId: offset + index + 1,
            version: "8",
            reason: UserDocumentRebuildReason.Backfill,
          })),
        );
        expect(result).toMatchObject({ rebuilt: batchSize, postPublication: { completed: batchSize } });
      }
    });
    const [coverage] = await sql`SELECT
      (SELECT count(*)::int FROM user_document WHERE schema_version = 2 AND source_version = 8 AND search_visible
        AND public_employments->0->'position'->'customAttributes' = '{"grade":5}'::jsonb
        AND jsonb_array_length(public_employments->0->'organization'->'path') = 5) AS users,
      (SELECT count(*)::int FROM organization_document WHERE schema_version = 2 AND source_version = 8 AND search_visible
        AND jsonb_array_length(path) = 5 AND custom_attributes ? 'floor') AS organizations,
      (SELECT count(*)::int FROM user_document WHERE schema_version = 2 AND source_version = 8 AND NOT search_visible) AS user_tombstones,
      (SELECT count(*)::int FROM organization_document WHERE schema_version = 2 AND source_version = 8 AND NOT search_visible) AS org_tombstones`;
    expect(coverage).toEqual({
      users: liveRows,
      organizations: liveRows,
      user_tombstones: totalRows - liveRows,
      org_tombstones: totalRows - liveRows,
    });
    return { organization, user, gin: await ginSizes() };
  }

  const ordinary = await run("ordinary");
  const partial = await run("partial");
  console.info(
    "Directory v2 worker batch publication",
    JSON.stringify({
      postgres: (await sql`SHOW server_version`)[0]?.server_version,
      batchSize,
      liveRows,
      totalRows,
      additionalAncestors: 4,
      ordinary,
      partial,
    }),
  );
}, 30_000);

async function fillCapacityTables() {
  const { sql } = getHarness();
  const tables = await sql<{ relpersistence: string }[]>`
    SELECT relpersistence FROM pg_class
    WHERE oid IN ('user_document'::regclass, 'organization_document'::regclass)`;
  expect(tables.map(({ relpersistence }) => relpersistence)).toEqual(["p", "p"]);
  const organization = await measurePublication(async () => {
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
    FROM generate_series(1, 12000) AS id
    CROSS JOIN LATERAL (SELECT 'ORG-' || id AS code, 'Organization ' || id || ' ' || md5(id::text) AS name,
      ARRAY[CASE WHEN id % 2000 = 0 THEN 'RARE' ELSE 'ROOT' END, 'DIV', 'DEPT', 'TEAM', 'ORG-' || id] AS path_codes) AS facts`;
    await sql`INSERT INTO organization_document (organization_id, schema_version, source_version, search_visible)
      SELECT id, 2, 1, false FROM generate_series(12001, 48000) AS id`;
  });
  const user = await measurePublication(async () => {
    await sql`INSERT INTO user_document
    (user_id, subject_identifier, schema_version, source_version, published_at, search_visible, username,
      name, user_type, status, custom_attributes, public_employments, employment_roles,
      org_path_codes, role_keys)
    SELECT organization_id, gen_random_uuid(), 2, 1, now(), true, 'user-' || organization_id,
      'User ' || organization_id, ${UserType.Formal}, ${UserStatus.Enable}, '{"remote":false}',
      jsonb_build_array(jsonb_build_object(
        'isPrimary', true,
        'organization', jsonb_build_object('code', code, 'name', name, 'type', type, 'path', path, 'customAttributes', custom_attributes),
        'position', jsonb_build_object('code', CASE WHEN organization_id % 2000 = 0 THEN 'RARE-POS' ELSE 'POSITION-' || organization_id END,
          'name', 'Position ' || organization_id, 'customAttributes', jsonb_build_object('grade', organization_id % 10, 'label', md5(code))),
        'responsibilities', '[]'::jsonb)),
      jsonb_build_object('global', '[["global:reader"]]'::jsonb,
        'clients', jsonb_build_object('c:bench', jsonb_build_array(jsonb_build_array(roles.client_role)))),
      path_codes, ARRAY['c:5:bench:' || roles.client_role, 'g:global:reader']
    FROM organization_document
    CROSS JOIN LATERAL (SELECT CASE WHEN organization_id % 2000 = 0 THEN 'rare-role' ELSE 'common-role' END AS client_role) AS roles WHERE search_visible`;
    await sql`INSERT INTO user_document (user_id, subject_identifier, schema_version, source_version, published_at, search_visible)
    SELECT id, gen_random_uuid(), 2, 1, now(), false FROM generate_series(12001, 48000) AS id`;
  });
  await sql`VACUUM (ANALYZE) user_document`;
  await sql`VACUUM (ANALYZE) organization_document`;
  return { user, organization };
}
