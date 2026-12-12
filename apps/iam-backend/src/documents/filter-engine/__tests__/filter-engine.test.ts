import { expect, test } from "bun:test";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { z } from "zod";
import {
  createDocumentSchema,
  FilterValidationError,
  searchCollection,
  searchObject,
  searchScalar,
  searchScalarArray,
} from "../index";
import { createSqlFilterEngine, type FilterCompileContext, jsonbPathEqualsAny, textArray } from "../sql";

test("compiles a parsed filter repeatedly without reapplying its value schema", () => {
  const engine = createSqlFilterEngine(
    searchObject({
      code: searchScalar(
        z.string(),
        z.string().transform((value) => `parsed-${value}`),
      ),
    }),
  );
  const raw = { field: "code", op: "eq", value: "A" };
  const parsed = engine.parse(raw);
  const dialect = new PgDialect();

  expect(dialect.sqlToQuery(engine.compile(parsed, { document: sql`first_document` })).params).toEqual([
    "code",
    '"parsed-A"',
  ]);
  expect(dialect.sqlToQuery(engine.compile(parsed, { document: sql`second_document` })).sql).toContain(
    "second_document",
  );
  const request = z.object({ filter: engine.parsedFilterSchema }).parse({ filter: raw });
  expect(dialect.sqlToQuery(engine.compile(request.filter, { document: sql`first_document` })).params).toEqual([
    "code",
    '"parsed-A"',
  ]);
  expect(dialect.sqlToQuery(engine.compile(raw, sql`first_document`)).params).toEqual(["code", '"parsed-A"']);
});

test("a caller-defined document supplies its own typed paths and strict document schema", () => {
  const structure = searchObject({
    record: searchObject({
      label: searchScalar(z.string(), z.string().max(128)),
      rank: searchScalar(z.number().int(), z.number().int()),
    }),
  });
  const engine = createSqlFilterEngine(structure);
  expect(engine.filterSchema.parse({ field: "record.rank", op: "in", value: [2, 2, 3] })).toEqual({
    field: "record.rank",
    op: "in",
    value: [2, 3],
  });
  expect(() => engine.compile({ field: "record.rank", op: "eq", value: "2" }, sql`document`)).toThrow(
    FilterValidationError,
  );
  expect(() => engine.compile({ field: "user.name", op: "eq", value: "Alice" }, sql`document`)).toThrow(
    FilterValidationError,
  );
  const documentSchema = createDocumentSchema(structure);
  expect(documentSchema.parse({ record: { label: "two", rank: 2 } })).toEqual({ record: { label: "two", rank: 2 } });
  expect(documentSchema.safeParse({ record: { label: "two", rank: 2, internalId: 4 } }).success).toBe(false);
});

test("caller-defined collections expose relative conditions within an exists scope", () => {
  const engine = createSqlFilterEngine(
    searchObject({
      entries: searchCollection({
        code: searchScalar(z.string(), z.string()),
        active: searchScalar(z.boolean(), z.boolean()),
      }),
    }),
  );
  const filter = {
    exists: {
      path: "entries",
      where: {
        and: [
          { field: "code", op: "eq", value: "A" },
          { field: "active", op: "eq", value: true },
        ],
      },
    },
  } satisfies z.infer<typeof engine.filterSchema>;
  expect(engine.filterSchema.parse(filter)).toEqual(filter);
  expect(engine.filterSchema.safeParse({ field: "entries.code", op: "eq", value: "A" }).success).toBe(false);
  expect(
    engine.filterSchema.safeParse({
      exists: { path: "entries", where: { field: "entries.code", op: "eq", value: "A" } },
    }).success,
  ).toBe(false);
});

test("retired subtree conditions are rejected for objects and scalar fields", () => {
  const engine = createSqlFilterEngine(
    searchObject({
      organization: searchObject({ code: searchScalar(z.string(), z.string()) }),
    }),
  );
  for (const field of ["organization", "organization.code"]) {
    const filter = { field, op: "withinSubtreeOf", value: "ROOT" };
    expect(engine.filterSchema.safeParse(filter).success).toBe(false);
    expect(() => engine.compile(filter, sql`document`)).toThrow(FilterValidationError);
  }
});

const engine = createSqlFilterEngine(
  searchObject({
    username: searchScalar(z.string().max(64), z.string().max(128)),
    entries: searchCollection({
      position: searchObject({ code: searchScalar(z.string(), z.string()) }),
      roles: searchScalarArray(z.string(), z.string()),
    }),
  }),
);
const dialect = new PgDialect();
const document = sql`document`;

const invalidStrings = ["\0", "\uD800", "\uDFFF"];
const validStrings = [String.raw`\u0000`, '"', "'", "\\", "$var", "\u0001", "🚀"] as const;

test("compiles impossible leaves to FALSE before applying not and exists", () => {
  for (const value of invalidStrings) {
    const eq = { field: "username", op: "eq", value };
    expect(dialect.sqlToQuery(engine.compile({ not: eq }, document))).toMatchObject({
      sql: "NOT (FALSE)",
      params: [],
    });
    expect(dialect.sqlToQuery(engine.compile({ ...eq, op: "in", value: [value] }, document))).toMatchObject({
      sql: "FALSE",
      params: [],
    });
    for (const condition of [
      { field: "roles", op: "containsAll", value: ["admin", value] },
      { field: "roles", op: "containsAny", value: [value] },
    ]) {
      const query = dialect.sqlToQuery(
        engine.compile({ exists: { path: "entries", where: { not: condition } } }, document),
      );
      expect(query.sql).toContain("WHERE NOT (FALSE)");
      expect(query.params).toEqual(["entries"]);
    }
  }
});

test("keeps representable literals in exact eq, in, containsAny and containsAll", () => {
  for (const value of validStrings) {
    const eq = { field: "username", op: "eq", value };
    expect(dialect.sqlToQuery(engine.compile(eq, document)).params).toEqual(["username", JSON.stringify(value)]);
    const list = { ...eq, op: "in", value: [...invalidStrings, value] };
    expect(dialect.sqlToQuery(engine.compile(list, document)).params).toEqual(["username", JSON.stringify(value)]);
  }

  const filter = (op: string, values: readonly string[]) => ({
    exists: { path: "entries", where: { field: "roles", op, value: values } },
  });
  expect(
    dialect.sqlToQuery(engine.compile(filter("containsAny", [...invalidStrings, ...validStrings]), document)).params,
  ).toEqual(["entries", ...validStrings.flatMap((value) => ["roles", JSON.stringify([value])])]);
  expect(dialect.sqlToQuery(engine.compile(filter("containsAll", validStrings), document)).params).toEqual([
    "entries",
    "roles",
    JSON.stringify(validStrings),
  ]);
});

test("custom exact compilers use the fully scoped path and can iterate a different collection", () => {
  const parsed = engine.parse({
    and: [
      { field: "username", op: "eq", value: "alice" },
      {
        exists: {
          path: "entries",
          where: {
            and: [
              { field: "roles", op: "containsAny", value: ["admin"] },
              { field: "position.code", op: "eq", value: "engineer" },
            ],
          },
        },
      },
    ],
  });
  const context: FilterCompileContext = {
    paths: {
      username: {
        compileCondition: (condition) => (condition.op === "eq" ? sql`username = ${condition.value}` : undefined),
      },
      entries: {
        compileExists: ({ alias, compileWhere }) => {
          const entry = sql.identifier(alias);
          return sql`EXISTS (
            SELECT 1 FROM entry_slots AS ${entry}
            WHERE ${compileWhere(sql`${entry}.value`)}
          )`;
        },
      },
      "entries.roles": {
        compileCondition: (condition, scope) =>
          scope.alias === undefined
            ? undefined
            : sql`${sql.identifier(scope.alias)}.roles @> ${JSON.stringify(condition.value)}::jsonb`,
      },
    },
  };
  const query = dialect.sqlToQuery(engine.compile(parsed, context));

  expect(query.sql).toContain("username = $1");
  expect(query.sql).toContain("FROM entry_slots");
  const alias = query.sql.match(/AS ("[^"]+")/)?.[1];
  expect(alias).toBeDefined();
  expect(query.sql).toContain(`${alias}.roles`);
  expect(query.sql).toContain(`${alias}.value`);
  expect(query.params).toEqual(["alice", '["admin"]', "position", "code", '"engineer"']);
});

test("candidate clauses respect polarity and exact predicates remain in the query", () => {
  const username = { field: "username", op: "eq", value: "alice" };
  const position = {
    exists: { path: "entries", where: { field: "position.code", op: "eq", value: "engineer" } },
  };
  const unindexed = {
    exists: { path: "entries", where: { field: "roles", op: "containsAny", value: ["admin"] } },
  };
  const forbiddenCandidate = {
    exists: { path: "entries", where: { not: position.exists.where } },
  };
  const paths: FilterCompileContext["paths"] = {
    username: { extractCandidate: () => [sql`username_candidate`] },
    "entries.position.code": { extractCandidate: () => [sql`position_candidate`] },
  };
  const compile = (input: unknown, includeCandidates?: boolean) =>
    dialect.sqlToQuery(engine.compile(engine.parse(input), { document, paths, includeCandidates })).sql;

  expect(compile({ and: [username, position, unindexed] })).toMatch(/username_candidate.*AND.*position_candidate/s);
  expect(compile({ or: [username, position] })).toMatch(/username_candidate.*OR.*position_candidate/s);
  expect(compile({ or: [username, unindexed] })).not.toMatch(/_candidate/);
  expect(compile({ not: position })).not.toMatch(/_candidate/);
  expect(compile(forbiddenCandidate)).not.toMatch(/_candidate/);
  expect(compile({ and: [username, position] }, false)).not.toMatch(/_candidate/);
  expect(compile({ or: [username, position] })).toContain("jsonb_array_elements");
});

test("exact and candidate hooks receive the same safe conditions", () => {
  const calls: { exact: unknown[]; candidate: unknown[] } = { exact: [], candidate: [] };
  const context: FilterCompileContext = {
    document,
    paths: {
      "entries.roles": {
        compileCondition: (condition) => {
          calls.exact.push(condition);
          return undefined;
        },
        extractCandidate: (condition) => {
          calls.candidate.push(condition);
          return undefined;
        },
      },
    },
  };
  const where = [
    { field: "roles", op: "containsAny", value: [...invalidStrings, "🚀"] },
    { field: "roles", op: "containsAll", value: ["🚀", ...invalidStrings] },
  ];
  engine.compile(engine.parse({ exists: { path: "entries", where: { or: where } } }), context);
  expect(calls).toEqual({
    exact: [{ field: "roles", op: "containsAny", value: ["🚀"] }],
    candidate: [{ field: "roles", op: "containsAny", value: ["🚀"] }],
  });
});

test("parse rejects filters over the language budgets with FilterValidationError", () => {
  const leaf = { field: "username", op: "eq", value: "alice" };
  let tooDeep: unknown = leaf;
  for (let index = 0; index < 10_000; index++) tooDeep = { not: tooDeep };
  const invalidFilters = [
    tooDeep,
    { and: Array.from({ length: 8 }, () => ({ or: Array.from({ length: 8 }, () => leaf) })) },
    { or: Array.from({ length: 17 }, () => leaf) },
    { ...leaf, op: "in", value: Array.from({ length: 51 }, (_, index) => `user-${index}`) },
    { ...leaf, op: "in", value: Array.from({ length: 501 }, () => "alice") },
  ];
  for (const filter of invalidFilters) expect(() => engine.parse(filter)).toThrow(FilterValidationError);
  const atRawLimit = engine.parse({ ...leaf, op: "in", value: Array.from({ length: 500 }, () => "alice") });
  expect("value" in atRawLimit && atRawLimit.value).toEqual(["alice"]);
});

test("enforces a single candidate clause budget across nested branches", () => {
  const context: FilterCompileContext = {
    document,
    paths: {
      "entries.roles": {
        extractCandidate: (condition) =>
          condition.op === "containsAll" ? condition.value.map((value) => sql`role_candidate(${value})`) : undefined,
      },
    },
  };
  const roles = (count: number) => ({
    exists: {
      path: "entries",
      where: {
        field: "roles",
        op: "containsAll",
        value: Array.from({ length: count }, (_, index) => `role-${index}`),
      },
    },
  });
  const atBudget = engine.parse({ and: [roles(50), { or: [roles(7), roles(7)] }] });
  const overBudget = engine.parse({ and: [roles(50), { or: [roles(7), roles(8)] }] });
  const droppedOrWithSibling = engine.parse({
    and: [{ or: [roles(50), { field: "username", op: "eq", value: "alice" }] }, roles(20)],
  });

  expect(dialect.sqlToQuery(engine.compile(atBudget, context)).sql.match(/role_candidate/g)).toHaveLength(64);
  expect(dialect.sqlToQuery(engine.compile(overBudget, context))).toEqual(
    dialect.sqlToQuery(engine.compile(overBudget, { ...context, includeCandidates: false })),
  );
  expect(dialect.sqlToQuery(engine.compile(droppedOrWithSibling, context)).sql.match(/role_candidate/g)).toHaveLength(
    20,
  );
});

test("binds full-length string values in an unbounded text array", () => {
  const overlongUsername = "a".repeat(65);
  expect(dialect.sqlToQuery(sql`username = ANY(${textArray([overlongUsername, "🚀"])})`)).toMatchObject({
    sql: "username = ANY(ARRAY[$1::text, $2::text])",
    params: [overlongUsername, "🚀"],
  });
  expect(dialect.sqlToQuery(textArray([]))).toMatchObject({ sql: "ARRAY[]::text[]", params: [] });
});

test("binds a single JSONPath for up to 50 distinct values with quoted keys and JSON literals", () => {
  const compile = (values: readonly string[]) => {
    const filter = engine.parse({
      exists: { path: "entries", where: { field: "position.code", op: "in", value: values } },
    });
    return dialect.sqlToQuery(
      engine.compile(filter, {
        document,
        paths: {
          "entries.position.code": {
            extractCandidate: (condition) =>
              condition.op === "in"
                ? [jsonbPathEqualsAny(sql`public_entries`, [null, 'position."key', "code"], condition.value)]
                : undefined,
          },
        },
      }),
    );
  };
  const values = [...validStrings, ...Array.from({ length: 43 }, (_, index) => `position-${index}`)];
  for (const count of [1, 50]) {
    const query = compile([...values.slice(0, count), validStrings[0]]);
    expect(query.sql).toContain("public_entries @? ($1::jsonpath)");
    expect(query.sql.match(/@\?/g)).toHaveLength(1);
    expect(query.sql).not.toMatch(/@>|jsonb_path_exists/);
    const path = query.params[0] as string;
    expect(path).toStartWith(String.raw`lax $[*]."position.\"key"."code" ? (`);
    expect(path.split(" || ")).toHaveLength(count);
    for (const value of values.slice(0, count)) expect(path).toContain(`@ == ${JSON.stringify(value)}`);
  }
});

test("wraps the exact predicate and keeps the candidate outside the wrapper", () => {
  const filter = engine.parse({ field: "username", op: "eq", value: "alice" });
  const query = dialect.sqlToQuery(
    engine.compile(filter, {
      document,
      paths: { username: { extractCandidate: () => [sql`candidate`], compileCondition: () => sql`exact_match` } },
      wrapExact: (predicate) => sql`wrapped(${predicate})`,
    }),
  );
  expect(query.sql).toMatch(/candidate\)+ AND wrapped\(\(+exact_match\)/u);
});

test.each(["__proto__", "constructor", "toString"])("rejects inherited field and collection names %s", (name) => {
  expect(engine.filterSchema.safeParse({ field: name, op: "eq", value: "admin" }).success).toBe(false);
  expect(
    engine.filterSchema.safeParse({ exists: { path: name, where: { field: "username", op: "eq", value: "a" } } })
      .success,
  ).toBe(false);
});

test.each([
  { op: "in", filter: { field: "username", op: "in", value: [] } },
  {
    op: "containsAny",
    filter: { exists: { path: "entries", where: { field: "roles", op: "containsAny", value: [] } } },
  },
  {
    op: "containsAll",
    filter: { exists: { path: "entries", where: { field: "roles", op: "containsAll", value: [] } } },
  },
])("rejects an empty $op operand", ({ filter }) => {
  expect(engine.filterSchema.safeParse(filter).success).toBe(false);
});
