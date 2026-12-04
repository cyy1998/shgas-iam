import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import type { AcceptedAuthorization, CustomSsoCodeRecord } from "@backend/protocols/custom-sso/protocol/state";
import { createCustomSsoState, randomHandle } from "@backend/protocols/custom-sso/protocol/state";
import { tokenDigest } from "@backend/protocols/custom-sso/protocol/token-state";
import { releaseTogether } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { waitForCondition } from "@iam/test-support/external-test-resources";

const harness = useExclusiveRedisTestHarness();
const authorization: AcceptedAuthorization = {
  clientCode: "rp",
  callbackEndpoint: "https://rp.example/redeem",
  redirectUrl: "https://rp.example/orders",
  redeemer: "business",
  state: "original",
};

async function fixture() {
  const { clients, keyPrefix } = await harness().openScope("custom-sso", ["writer", "reader"]);
  const namespace = keyPrefix.slice(0, -1);
  return {
    redis: clients.reader,
    prefix: `${keyPrefix}custom-sso:v1:`,
    writer: createCustomSsoState(clients.writer, namespace),
    reader: createCustomSsoState(clients.reader, namespace),
  };
}

function acceptedCode(): CustomSsoCodeRecord {
  const issuedAt = Date.now();
  return {
    ...authorization,
    version: 1,
    protocol: "custom_sso",
    codeId: randomHandle(),
    userSessionId: randomUUID(),
    clientSessionId: randomUUID(),
    userSessionInstance: randomUUID(),
    clientSessionInstance: randomUUID(),
    issuedAt,
    expiresAt: issuedAt + 30_000,
  };
}

test("Code consumption compares the stored record and allows one winner across Redis connections", async () => {
  const { writer, reader } = await fixture();
  const record = acceptedCode();
  await writer.saveCode(record);
  const code = `${record.codeId}.${record.userSessionId}.${record.clientSessionId}`;
  expect(await reader.readCode("other", code)).toBeNull();
  const saved = await reader.readCode(record.clientCode, code);
  if (!saved) throw new Error("Expected the saved Code");
  expect(saved).toEqual(record);
  expect(await reader.consumeCode({ ...saved, state: "different" })).toBe("changed");
  const consumed = await releaseTogether([() => writer.consumeCode(saved), () => reader.consumeCode(saved)]);
  expect(consumed.sort()).toEqual(["consumed", "missing"]);
  expect(await reader.readCode(record.clientCode, code)).toBeNull();
});

test("Redis expires the Code at a shortened PEXPIRE deadline", async () => {
  const { writer, reader, redis, prefix } = await fixture();
  const record = acceptedCode();
  await writer.saveCode(record);
  const code = `${record.codeId}.${record.userSessionId}.${record.clientSessionId}`;
  const key = `${prefix}code:${tokenDigest(JSON.stringify([record.clientCode, record.userSessionId, record.clientSessionId, record.codeId]))}`;
  expect(await redis.pexpiretime(key)).toBe(record.expiresAt);
  expect(await reader.readCode(record.clientCode, code)).toEqual(record);
  expect(await redis.pexpire(key, 5)).toBe(1);
  await waitForCondition(async () => (await redis.pttl(key)) === -2, { description: "Custom SSO Code expiry" });
  expect(await reader.readCode(record.clientCode, code)).toBeNull();
  expect(await writer.consumeCode(record)).toBe("missing");
});

test("continuation preserves original parameters, binds the browser, and is consumed once", async () => {
  const { writer, reader } = await fixture();
  const handle = await writer.saveContinuation(authorization, "original-browser", 60);
  expect(await reader.readContinuation(handle, "other-browser")).toBeNull();
  expect(await reader.consumeContinuation(handle, "other-browser")).toBe(false);
  expect(await reader.readContinuation(handle, "original-browser")).toMatchObject(authorization);
  const resumed = await releaseTogether([
    () => writer.consumeContinuation(handle, "original-browser"),
    () => reader.consumeContinuation(handle, "original-browser"),
  ]);
  expect(resumed.sort()).toEqual([false, true]);
  expect(await reader.readContinuation(handle, "original-browser")).toBeNull();
});
