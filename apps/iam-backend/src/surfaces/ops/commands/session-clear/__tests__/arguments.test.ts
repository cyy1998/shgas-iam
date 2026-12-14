import { expect, test } from "bun:test";
import { parseSessionClearArgs } from "../arguments";

const stopped = ["--writers-stopped", "--drained"];
const scope = stopped;
test("session cleanup requires stopped writers and drained connections", () => {
  expect(parseSessionClearArgs(["apply", ...scope])).toEqual({ mode: "apply", deadlineMs: 300000 });
  expect(() => parseSessionClearArgs(["apply", "--writers-stopped"])).toThrow();
  expect(() => parseSessionClearArgs(["apply", "--drained"])).toThrow();
});
test.each([
  ["incomplete scope", ["--layout", "unified"]],
  ["unsupported layout", ["--layout", "source", "--kernel-namespace", "maintenance", ...stopped]],
  ["retired Client filter", [...scope, "--client-code", "alpha"]],
  ["retired artifact filter", [...scope, "--artifacts", "authorization"]],
  ["duplicate owner", [...scope, "--owner", "all", "--owner", "kernel"]],
  ["wildcard namespace", ["--layout", "unified", "--owner", "kernel", "--kernel-namespace", "*", ...stopped]],
  [
    "wildcard Custom SSO namespace",
    ["--layout", "unified", "--owner", "custom-sso", "--custom-namespace", "maintenance*", ...stopped],
  ],
  [
    "wildcard OIDC namespace",
    ["--layout", "unified", "--owner", "oidc", "--oidc-namespace", "maintenance*", ...stopped],
  ],
  ["excessive deadline", [...scope, "--deadline-ms", "300001"]],
  ["unexpected positional mode", [...scope, "apply"]],
] as const)("session cleanup rejects %s", (_name, args) => {
  expect(() => parseSessionClearArgs(["apply", ...args])).toThrow();
});
