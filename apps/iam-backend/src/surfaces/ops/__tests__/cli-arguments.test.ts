import { expect, mock, spyOn, test } from "bun:test";
import { runOps } from "../bootstrap";
import { parseCommandDeadline } from "../commands/deadline-option";

const operations = [
  ["db", "migrate"],
  ["seed", "init"],
  ["seed", "reset"],
  ["client", "add-callback"],
  ["client", "remove-callback"],
  ["document", "sync"],
  ["user-document", "backfill"],
  ["user-document", "repair"],
  ["user-document", "verify-postgres"],
  ["organization-document", "backfill"],
  ["organization-document", "repair"],
  ["organization-document", "verify"],
  ["session", "inventory"],
  ["session", "apply"],
  ["session", "verify"],
  ["employment", "verify"],
  ["initialize", "source"],
  ["audit-action", "inventory"],
  ["audit-action", "apply"],
  ["audit-action", "verify"],
] as const;

test.each([[], ["--help"], ["-h"], ["help"]].map((args) => ({ args })))(
  "root help %j advertises maintenance groups before loading configuration",
  async ({ args }) => {
    const loadEnvironment = mock(() => {});
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      await runOps([...args], process, loadEnvironment);
      const output = log.mock.calls.flat().join("\n");
      for (const group of new Set(operations.map(([group]) => group))) {
        expect(output).toContain(`  ${group}:`);
      }
      expect(loadEnvironment).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  },
);

test.each(operations)("%s %s help bypasses maintenance configuration", async (group, operation) => {
  const loadEnvironment = mock(() => {});
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    await runOps([group, operation, "--", "--help"], process, loadEnvironment);
    expect(log.mock.calls.flat().join("\n")).toContain(`iam-ops ${group} ${operation}`);
    expect(loadEnvironment).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
  }
});

test.each([
  { args: ["user-document", "destroy"] },
  { args: ["user-document", "constructor"] },
  { args: ["__proto__", "repair"] },
  { args: ["client-snapshot", "repair"] },
])("unknown command %j fails before loading configuration", async ({ args }) => {
  const loadEnvironment = mock(() => {});
  let failure: unknown;
  try {
    await runOps([...args], process, loadEnvironment);
  } catch (error) {
    failure = error;
  }
  expect(failure).toEqual(new Error("Unknown Ops command"));
  expect(loadEnvironment).not.toHaveBeenCalled();
});

test("document maintenance uses its production deadline unless explicitly overridden", () => {
  expect(parseCommandDeadline(undefined)).toBe(30_000);
  expect(parseCommandDeadline("200")).toBe(200);
});
