import { expect, test } from "bun:test";
import { parseLegacyCacheArgs } from "../arguments";

test.each(["inventory", "verify"])("%s defaults to all owners without a writer stop", (mode) => {
  expect(parseLegacyCacheArgs([mode])).toEqual({ mode, owner: "all", deadlineMs: 300_000 });
});

test("apply accepts a single owner and an explicit deadline", () => {
  const input = parseLegacyCacheArgs([
    "apply",
    "--",
    "--writers-stopped",
    "--owner=subject-facts",
    "--deadline-ms",
    "100",
  ]);
  expect(input).toEqual({ mode: "apply", owner: "subject-facts", deadlineMs: 100 });
});

test.each([
  ["apply without writer stop", ["apply"]],
  ["unknown mode", ["delete"]],
  ["unknown owner", ["inventory", "--owner", "other"]],
  ["repeated owner", ["inventory", "--owner=all", "--owner", "subject-facts"]],
  ["repeated writer stop", ["apply", "--writers-stopped", "--writers-stopped"]],
  ["excessive deadline", ["inventory", "--deadline-ms", "300001"]],
  ["invalid deadline", ["verify", "--deadline-ms", "0"]],
  ["unknown flag", ["verify", "--drained"]],
  ["extra positional argument", ["inventory", "apply"]],
  ["missing mode", []],
] as const)("rejects %s", (_name, args) => {
  expect(() => parseLegacyCacheArgs([...args])).toThrow();
});
