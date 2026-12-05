import { afterEach, beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { SUBJECT_FACTS_CACHE_KEY_PREFIX } from "@backend/documents/core/user/subject-facts";
import { createSessionMaintenanceTestFixture } from "@backend/identity/session-kernel/testing";
import type { LegacyCacheMode } from "@backend/platform/runtime/maintenance";
import {
  createExclusiveRedisTestHarness,
  seedRedisTestSentinels,
  waitForCondition,
} from "@iam/test-support/external-test-resources";
import type Redis from "ioredis";
import { createHangingRedisServer } from "../support/hanging-redis-server";
import { overrideOpsRedisTestUrl } from "../support/redis-test-url";
import { runOpsCommand } from "../support/run-ops-command";

const harness = createExclusiveRedisTestHarness();
let writer: Redis;
let observer: Redis;
beforeEach(async () => {
  const scope = await harness.openScope("ops-legacy-cache", ["writer", "observer"]);
  ({ writer, observer } = scope.clients);
});
afterEach(async () => {
  await harness.reset(true);
});

async function command(mode: LegacyCacheMode, args: string[] = [], expectedExitCode = 0, url = harness.url) {
  const pending = runOpsCommand({
    args: ["legacy-cache", mode, ...args],
    env: { NODE_ENV: "test", IAM_OPS_REDIS_URL: url },
    expectedExitCode,
  });
  harness.registerStopExecutor(async () => {
    await pending;
  });
  const { output, stdout } = await pending;
  const trimmed = stdout.trim();
  if (!trimmed) throw new Error(`Safe report missing for legacy-cache ${mode}`);
  expect(output).not.toContain(url);
  expect(output).not.toContain("sensitive-fixture");
  const report: unknown = JSON.parse(trimmed);
  expect(report).toMatchObject({ version: 1 });
  return { output, report };
}

async function observation(keys: readonly string[]) {
  return await Promise.all(
    keys.map(async (key) => ({ dump: await observer.dumpBuffer(key), expiry: await observer.pexpiretime(key) })),
  );
}

const legacyKeys = {
  "client-cache": "cache:client:legacy-test",
  "client-snapshot": "client-snapshot:v1:legacy-test",
  "subject-access": "subject-access:v1:legacy-test",
  "subject-facts": "user-document:subject-facts:legacy-test",
};
const stopped = ["--writers-stopped"];

async function seedLegacy() {
  await writer.set(legacyKeys["client-cache"], "sensitive-fixture");
  await writer.hset(legacyKeys["client-snapshot"], "credential", "sensitive-fixture");
  await writer.rpush(legacyKeys["subject-access"], "sensitive-fixture");
  await writer.sadd(legacyKeys["subject-facts"], "sensitive-fixture");
}

function expectedOwners(matching: number, removed: number, status = "completed") {
  return Object.keys(legacyKeys).map((owner) => ({ owner, status, matching, removed, unknown: 0 }));
}

test("inventory and verify observe legacy keys, apply deletes them, and a rerun preserves current state", async () => {
  await seedLegacy();
  const retained = [
    ...(await createSessionMaintenanceTestFixture(writer, "legacy-cache-test").seedUnified()),
    ...(await seedRedisTestSentinels(writer, [
      "client-cache:v1:client:",
      "client-cache:v1:secret:",
      "iam:subject-access:v1:",
      SUBJECT_FACTS_CACHE_KEY_PREFIX,
      "legacy-cache-test:custom-sso:v1:token:",
      "legacy-cache-test:oidc:v1:code:",
      "login-credential-nonce:",
      "unrelated:",
    ])),
  ];
  const targets = Object.values(legacyKeys);
  const baseline = await observation([...targets, ...retained]);
  const inventory = await command("inventory");
  expect(inventory.report).toEqual({
    version: 1,
    mode: "inventory",
    status: "completed",
    reason: "scope-complete",
    preservation: "requires_independent_baseline_comparison",
    owners: expectedOwners(1, 0),
  });
  const dirty = await command("verify", [], 1);
  expect(dirty.report).toMatchObject({
    status: "failed",
    reason: "operation-failed",
    owners: expectedOwners(1, 0, "failed"),
  });
  const afterRead = await observation([...targets, ...retained]);
  expect(afterRead).toEqual(baseline);

  const applied = await command("apply", stopped);
  expect(applied.report).toMatchObject({ status: "completed", owners: expectedOwners(1, 1) });
  const remaining = await observer.exists(...targets);
  expect(remaining).toBe(0);
  const afterApply = await observation(retained);
  expect(afterApply).toEqual(baseline.slice(targets.length));

  const verified = await command("verify");
  expect(verified.report).toMatchObject({ status: "completed", owners: expectedOwners(0, 0) });
  const repeated = await command("apply", stopped);
  expect(repeated.report).toMatchObject({ status: "completed", owners: expectedOwners(0, 0) });
  const afterRepeat = await observation(retained);
  expect(afterRepeat).toEqual(afterApply);
});

test("subject-facts owner preserves v2 and every other legacy owner", async () => {
  await seedLegacy();
  const active = `${SUBJECT_FACTS_CACHE_KEY_PREFIX}legacy-test`;
  await writer.set(active, "sensitive-fixture", "EX", 120);
  const retained = [legacyKeys["client-cache"], legacyKeys["client-snapshot"], legacyKeys["subject-access"], active];
  const baseline = await observation(retained);
  const scope = ["--owner", "subject-facts"];
  const applied = await command("apply", [...scope, ...stopped]);
  expect(applied.report).toMatchObject({
    status: "completed",
    owners: [{ owner: "subject-facts", status: "completed", matching: 1, removed: 1, unknown: 0 }],
  });
  const verified = await command("verify", scope);
  expect(verified.report).toMatchObject({
    status: "completed",
    owners: [{ owner: "subject-facts", status: "completed", matching: 0, removed: 0, unknown: 0 }],
  });
  const remaining = await observer.exists(legacyKeys["subject-facts"]);
  const after = await observation(retained);
  expect(remaining).toBe(0);
  expect(after).toEqual(baseline);
});

test("invalid arguments exit 2 before Redis configuration is read", async () => {
  const { output, report } = await command("apply", [], 2, "invalid-redis-configuration");
  expect(report).toEqual({ version: 1, status: "failed", reason: "invalid-input" });
  expect(output).not.toContain("IAM_OPS_REDIS_URL");
});

test("invalid Redis configuration exits 1 without exposing its value", async () => {
  const url = "redis://private-user:private-password@localhost/invalid-db";
  const { output, report } = await command("inventory", [], 1, url);
  expect(report).toMatchObject({ status: "failed", reason: "operation-failed", owners: [] });
  expect(output).toContain("IAM_OPS_REDIS_URL");
  expect(output).not.toContain("private-user");
  expect(output).not.toContain("private-password");
});

test("read-only commands require SCAN and apply additionally requires UNLINK", async () => {
  const username = `legacy-cache-${randomUUID()}`;
  const password = randomUUID();
  await writer.call("ACL", "SETUSER", username, "on", `>${password}`, "~cache:client:*", "+auth", "+select", "+scan");
  harness.registerStopExecutor(async () => {
    await writer.call("ACL", "DELUSER", username);
  });
  const url = overrideOpsRedisTestUrl({ username, password });
  const scope = ["--owner", "client-cache"];
  await writer.set(legacyKeys["client-cache"], "sensitive-fixture");
  const inventory = await command("inventory", scope, 0, url);
  expect(inventory.report).toMatchObject({ owners: [{ status: "completed", matching: 1, unknown: 0 }] });
  const verify = await command("verify", scope, 1, url);
  expect(verify.report).toMatchObject({ owners: [{ status: "failed", matching: 1, unknown: 0 }] });
  const denied = await command("apply", [...scope, ...stopped], 1, url);
  expect(denied.report).toMatchObject({ owners: [{ status: "failed", matching: 1, removed: 0, unknown: 1 }] });
  const retained = await observer.get(legacyKeys["client-cache"]);
  expect(retained).toBe("sensitive-fixture");

  await writer.call("ACL", "SETUSER", username, "+unlink");
  const applied = await command("apply", [...scope, ...stopped], 0, url);
  expect(applied.report).toMatchObject({ owners: [{ status: "completed", matching: 1, removed: 1, unknown: 0 }] });
  const verified = await command("verify", scope, 0, url);
  expect(verified.report).toMatchObject({ owners: [{ status: "completed", matching: 0, unknown: 0 }] });
  const remaining = await observer.exists(legacyKeys["client-cache"]);
  expect(remaining).toBe(0);
});

test("the configured deadline closes a nonresponding Redis connection", async () => {
  const server = await createHangingRedisServer();
  harness.registerStopExecutor(server.close);
  const started = performance.now();
  const [result] = await Promise.all([
    command("inventory", ["--deadline-ms", "100"], 1, overrideOpsRedisTestUrl({ port: server.port })),
    server.waitForConnection(AbortSignal.timeout(1_000)),
  ]);
  expect(result.report).toMatchObject({ status: "failed", reason: "operation-failed" });
  expect(performance.now() - started).toBeLessThan(1_000);
  await waitForCondition(() => server.connectionCount === 0, { timeoutMs: 2_000 });
});
