import { expect, test } from "bun:test";
import { resolve } from "node:path";

test("the public filter engine, document builder and admission evaluator can load without infrastructure", async () => {
  const entrypoints = [
    "filter-engine/index.ts",
    "core/user/build/document-builder.core.ts",
    "core/testing/admission-evaluator.ts",
  ].map((file) => resolve(import.meta.dir, "..", file));
  const { metafile } = await Bun.build({ entrypoints, target: "bun", metafile: true });
  if (!metafile) throw new Error("Missing document dependency graph");
  const infrastructure =
    /(?:^|\/)(?:drizzle-orm|drizzle-zod|postgres|ioredis|pg-boss|hono|@trpc\/server|platform\/(?:db|runtime\/redis|http))(?:\/|$)/;
  expect(Object.keys(metafile.inputs).filter((file) => infrastructure.test(file))).toEqual([]);
});
