import { expect, test } from "bun:test";
import { createSessionClearMaintenance } from "@backend/surfaces/ops/composition/session-clear-maintenance";
import { parseSessionClearArgs } from "../arguments";

test.each([
  ["custom-sso", "--custom-namespace"],
  ["oidc", "--oidc-namespace"],
])("session cleanup removes only keys in the exact %s scope", async (owner, namespaceFlag) => {
  const input = parseSessionClearArgs([
    "apply",
    "--layout",
    "unified",
    "--owner",
    owner,
    namespaceFlag,
    "maintenance:",
    "--writers-stopped",
    "--drained",
  ]);
  const key = `maintenance::${owner}:v1:owned`;
  const keys = new Set([key, `maintenance:${owner}:v1:other-namespace`, "maintenance::unified:v1:other-owner"]);
  const redis = {
    async scan(_cursor: string, _match: "MATCH", pattern: string): Promise<[string, string[]]> {
      return ["0", [...keys].filter((candidate) => candidate.startsWith(pattern.slice(0, -1)))];
    },
    async unlink(...matches: string[]) {
      return matches.filter((match) => keys.delete(match)).length;
    },
  };
  const [scope] = createSessionClearMaintenance(redis, input, new AbortController().signal);
  const report = await scope?.run();
  expect(report).toEqual({ matching: 1, removed: 1, unknown: 0 });
  expect(keys.has(key)).toBe(false);
  expect(keys.size).toBe(2);
});
