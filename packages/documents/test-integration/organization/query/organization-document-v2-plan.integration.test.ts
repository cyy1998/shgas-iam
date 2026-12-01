import { beforeEach, expect, test } from "bun:test";
import { relations } from "@iam/db/relations";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { drizzle } from "drizzle-orm/postgres-js";
import type { TransactionSql } from "postgres";
import {
  createOrganizationDocumentQueryRepository,
  createOrganizationDocumentQueryService,
} from "../../../src/organization";

const getHarness = useDrizzlePostgresTestHarness({ client: { max: 2, onnotice() {} } });
const rowCount = 32_000;

beforeEach(async () => {
  const { sql } = getHarness();
  await sql`INSERT INTO organization_document
    (organization_id, schema_version, source_version, search_visible, code, name, type, level,
      status, is_virtual, is_entity, path, custom_attributes, path_codes)
    SELECT id, 2, 1, true, facts.code, facts.name, '部门', 5, CASE WHEN id % 16 = 0 THEN 2 ELSE 1 END, false, true,
      (SELECT jsonb_agg(jsonb_build_object(
        'code', codes.code, 'name', CASE WHEN depth = 5 THEN facts.name ELSE 'Ancestor ' || depth END,
        'type', '部门', 'level', depth, 'distanceToTarget', 5 - depth
      ) ORDER BY depth)
      FROM unnest(keys.path_codes) WITH ORDINALITY AS codes(code, depth)),
      CASE WHEN id % 4 = 0 THEN '{"flag":false,"count":0,"values":[]}'::jsonb ELSE NULL END, keys.path_codes
    FROM generate_series(1, ${rowCount}) AS ids(id)
    CROSS JOIN LATERAL (SELECT 'ORG-' || lpad(id::text, 6, '0') AS code,
      'Organization ' || id || CASE WHEN id % 32 = 0 THEN repeat(md5(id::text), 120) ELSE '' END AS name) AS facts
    CROSS JOIN LATERAL (SELECT ARRAY[CASE WHEN id % 2000 = 0 THEN 'RARE' ELSE 'ROOT' END,
      'ANCESTOR-2', 'ANCESTOR-3', 'ANCESTOR-4', facts.code] AS path_codes) AS keys`;
  await sql`VACUUM (ANALYZE) organization_document`;
});

type Statement = { text: string; parameters: unknown[] };
type PlanMode = "force_custom_plan" | "force_generic_plan";
type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Subplan Name"?: string;
  "Actual Rows": number;
  "Actual Loops": number;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks": number;
  "Shared Read Blocks": number;
  Output?: string[];
  Plans?: PlanNode[];
};
type Explain = { Plan: PlanNode; "Execution Time": number };
const modes = ["force_custom_plan", "force_generic_plan"] as const;

function observeQueries() {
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
  return {
    statements,
    service: createOrganizationDocumentQueryService({ repository: createOrganizationDocumentQueryRepository(db) }),
  };
}

function flatten(plan: PlanNode): PlanNode[] {
  return [plan, ...(plan.Plans ?? []).flatMap(flatten)];
}

function literal(value: unknown) {
  if (typeof value === "number" && Number.isSafeInteger(value)) return String(value);
  if (typeof value === "string") return `'${value.replaceAll("'", "''")}'`;
  throw new Error("Unexpected benchmark parameter");
}

async function explain(tx: TransactionSql, statement: Statement, mode: PlanMode): Promise<Explain> {
  await tx.unsafe(`SET LOCAL plan_cache_mode = ${mode}`);
  await tx.unsafe(`PREPARE directory_plan AS ${statement.text}`);
  try {
    const parameters = statement.parameters.map(literal).join(", ");
    const execution = parameters ? `directory_plan(${parameters})` : "directory_plan";
    const [result] = await tx.unsafe<{ "QUERY PLAN": [Explain] }[]>(
      `EXPLAIN (ANALYZE, BUFFERS, VERBOSE, FORMAT JSON) EXECUTE ${execution}`,
    );
    if (!result) throw new Error("Missing Directory Document execution plan");
    return result["QUERY PLAN"][0];
  } finally {
    await tx`DEALLOCATE directory_plan`;
  }
}

test("the repository uses the live code B-tree and path-code GIN with both prepared plan modes", async () => {
  const { service, statements } = observeQueries();
  const root = await service.search({ filter: { field: "code", op: "eq", value: "ORG-002000" } });
  const membership = await service.search({
    filter: { field: "code", op: "in", value: ["ORG-002000", "ORG-004000"] },
  });
  // A parameterized unpaged LIMIT may favor primary-key order under a generic plan.
  // The paginated matching scan has to account for all candidates to produce the total.
  const subtree = await service.search({
    filter: { exists: { path: "path", where: { field: "code", op: "in", value: ["RARE", "ABSENT"] } } },
    select: ["code"],
    paginate: true,
  });
  const detail = await service.getByCode("ORG-002000");
  const attributes = await service.search({
    filter: { field: "code", op: "eq", value: "ORG-002000" },
    select: ["customAttributes"],
    paginate: true,
  });
  expect(root.items).toEqual([{ code: "ORG-002000", name: "Organization 2000" }]);
  expect(membership.total).toBe(2);
  expect(subtree.total).toBe(16);
  expect(detail.path[0]?.code).toBe("RARE");
  expect(attributes.items).toEqual([{ customAttributes: { flag: false, count: 0, values: [] } }]);

  const [scalar, inList, path, exact, attr] = statements;
  if (!scalar || !inList || !path || !exact || !attr) throw new Error("Missing repository statements");
  expect(scalar.text).not.toMatch(/"path"|"path_codes"|"custom_attributes"/u);
  expect(attr.text).not.toMatch(/"path"|"path_codes"/u);
  expect(attr.text).toContain('"custom_attributes"');

  await getHarness().sql.begin(async (tx) => {
    for (const mode of modes) {
      for (const statement of [scalar, inList, exact]) {
        const plan = await explain(tx, statement, mode);
        expect(flatten(plan.Plan).map((node) => node["Index Name"])).toContain("organization_document_code_idx");
      }
      const plan = await explain(tx, path, mode);
      expect(flatten(plan.Plan)).toContainEqual(
        expect.objectContaining({
          "Node Type": "Bitmap Index Scan",
          "Index Name": "organization_document_path_codes_gin_idx",
          "Actual Rows": 16,
        }),
      );
    }
  });
});

// In this 32,000-row fixture, each plan mode found all 2,000 matches for count. The independent page
// stopped its ordered index scan at 21 qualifying rows (315 filtered); it still used 3,657 shared
// buffers versus 3,616 for the shared CTE. Keep the shared CTE to evaluate the exact filter once
// and bound payload reads to 20 primary-key probes. Elapsed times are reported, not asserted.
test("compares the shared narrow matching CTE with independently planned count and ordered page", async () => {
  const { service, statements } = observeQueries();
  const pageSize = 20;
  const result = await service.search({
    filter: { field: "status", op: "eq", value: 2 },
    sort: [{ field: "code", direction: "asc" }],
    select: ["path"],
    paginate: true,
    pageSize,
  });
  const [deferred] = statements;
  if (!deferred) throw new Error("Missing deferred page statement");
  const independent: Statement = {
    text: `WITH total AS (
        SELECT count(*) AS count FROM organization_document
        WHERE search_visible AND schema_version = $1 AND status IS NOT NULL AND status = $2
      ), page AS (
        SELECT organization_id, code FROM organization_document
        WHERE search_visible AND schema_version = $1 AND status IS NOT NULL AND status = $2
        ORDER BY code ASC NULLS LAST, organization_id ASC LIMIT $3
      )
      SELECT page.organization_id, total.count, doc.path FROM total
      LEFT JOIN page ON true
      LEFT JOIN LATERAL (
        SELECT path FROM organization_document WHERE organization_id = page.organization_id LIMIT 1
      ) doc ON true
      ORDER BY page.code ASC NULLS LAST, page.organization_id ASC`,
    parameters: [2, 2, pageSize],
  };
  const total = rowCount / 16;
  expect(result.total).toBe(total);
  expect(result.items.map((item) => item.path?.at(-1)?.code)).toEqual(
    Array.from({ length: pageSize }, (_, index) => `ORG-${String((index + 1) * 16).padStart(6, "0")}`),
  );
  const { sql } = getHarness();
  const alternative = await sql.unsafe<{ organization_id: number; count: string; path: unknown }[]>(independent.text, [
    2,
    2,
    pageSize,
  ]);
  expect(alternative.map(({ path }) => path)).toEqual(result.items.map(({ path }) => path));
  expect(alternative.every(({ count }) => Number(count) === result.total)).toBe(true);

  await sql.begin(async (tx) => {
    for (const mode of modes) {
      const shared = await explain(tx, deferred, mode);
      const split = await explain(tx, independent, mode);
      const matching = flatten(shared.Plan).find((node) => node["Subplan Name"] === "CTE matching");
      expect(matching?.["Actual Rows"]).toBe(total);
      expect(matching?.Output?.map((name) => name.split(".").at(-1))).toEqual(["organization_id", "code"]);
      const earlyScan = flatten(split.Plan).find((node) => node["Index Name"] === "organization_document_code_idx");
      expect(earlyScan?.["Actual Rows"]).toBeLessThan(total);
      const payloadScan = flatten(shared.Plan).find((node) => node["Index Name"] === "organization_document_pkey");
      expect(payloadScan?.["Actual Rows"]).toBe(1);
      expect(payloadScan?.["Actual Loops"]).toBe(pageSize);
      console.info("Organization page plan", {
        mode,
        shared: {
          rows: matching?.["Actual Rows"],
          ms: shared["Execution Time"],
          buffers: shared.Plan["Shared Hit Blocks"] + shared.Plan["Shared Read Blocks"],
        },
        independent: {
          rows: earlyScan?.["Actual Rows"],
          rejected: earlyScan?.["Rows Removed by Filter"],
          ms: split["Execution Time"],
          buffers: split.Plan["Shared Hit Blocks"] + split.Plan["Shared Read Blocks"],
        },
      });
    }
  });
});
