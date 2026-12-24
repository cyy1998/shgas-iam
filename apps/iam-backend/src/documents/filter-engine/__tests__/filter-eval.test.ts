import { expect, test } from "bun:test";
import { z } from "zod";
import { createFilterEngine, searchStructureFromSchema } from "../index";
import { evaluateFilter } from "../testing/filter-eval";

const engine = createFilterEngine(
  searchStructureFromSchema(
    z.object({
      profile: z.object({ label: z.string().nullable(), rank: z.int() }),
      groups: z.array(z.object({ active: z.boolean(), tags: z.array(z.string()) })),
    }),
  ),
);
const document = {
  profile: { label: null, rank: 2 },
  groups: [
    { active: true, tags: ["one", "two"] },
    { active: false, tags: ["three"] },
  ],
};
const matches = (filter: unknown) => evaluateFilter(engine.parse(filter), document);

test("uses two-valued predicates for nullable fields and compares scalars without coercion", () => {
  const label = { field: "profile.label", op: "eq", value: "two" };
  const rank = { field: "profile.rank", op: "in", value: [1, 2, 2] };
  expect(matches(label)).toBe(false);
  expect(matches({ and: [{ not: label }, { or: [rank, label] }] })).toBe(true);
  expect(evaluateFilter(engine.parse(rank), { profile: { rank: "2" } })).toBe(false);
  expect(evaluateFilter(engine.parse({ not: label }), {})).toBe(true);
});

test("exists binds all conditions to one element and empty collections never match", () => {
  function group(op: string, value: string[]) {
    return {
      exists: {
        path: "groups",
        where: {
          and: [
            { field: "active", op: "eq", value: true },
            { field: "tags", op, value },
          ],
        },
      },
    };
  }
  expect(matches(group("containsAll", ["one", "two", "two"]))).toBe(true);
  expect(matches(group("containsAny", ["three", "two"]))).toBe(true);
  expect(matches(group("containsAny", ["three"]))).toBe(false);
  expect(matches(group("containsAll", ["one", "three"]))).toBe(false);
  expect(evaluateFilter(engine.parse(group("containsAny", ["two"])), { groups: [] })).toBe(false);
  expect(matches(group("containsAny", ["\0", "one"]))).toBe(true);
  expect(matches(group("containsAll", ["\0", "one"]))).toBe(false);
});

test("strings that cannot be stored never match even when present in memory", () => {
  for (const value of ["\0", "\ud800"]) {
    const condition = { field: "profile.label", op: "eq", value };
    expect(evaluateFilter(engine.parse(condition), { profile: { label: value } })).toBe(false);
    expect(matches({ not: condition })).toBe(true);
  }
});

test("array values are not traversed as objects by path lookup", () => {
  const numericKey = { field: "profile.label", op: "eq", value: "x" };
  expect(evaluateFilter(engine.parse(numericKey), { profile: ["x"] })).toBe(false);
  const lengthEngine = createFilterEngine(
    searchStructureFromSchema(z.object({ profile: z.object({ length: z.int() }) })),
  );
  expect(evaluateFilter(lengthEngine.parse({ field: "profile.length", op: "eq", value: 1 }), { profile: ["x"] })).toBe(
    false,
  );
});
