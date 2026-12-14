import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  consumeTransientState,
  digest,
  readTransientState,
  revokeClientSession as revokeClient,
  saveTransientState,
} from "@backend/identity/session-kernel/postgres";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createOidcState } from "@backend/protocols/oidc/state";
import { randomHandle } from "@backend/protocols/oidc/wire";
import { createExclusiveRedisTestHarness, runWithOwnedTestResources } from "@iam/test-support/external-test-resources";
import type Redis from "ioredis";
import { createOidcProtocolFixture } from "./oidc-protocol.fixture";

async function fixture() {
  const harness = createExclusiveRedisTestHarness();
  const { url } = harness;
  let closePromise: Promise<void> | undefined;
  function trackConnection(redis: Redis) {
    harness.registerClient(redis);
    return redis;
  }
  function close() {
    closePromise ??= harness.reset();
    return closePromise;
  }
  try {
    return { ...(await createOidcProtocolFixture(harness)), url, trackConnection, close };
  } catch (error) {
    return await runWithOwnedTestResources<never>(async ({ registerCleanup }) => {
      registerCleanup(close);
      throw error;
    });
  }
}

test("OIDC record keeps original instance and fixed deadline when authorization renews or recreates relationship", async () => {
  return await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const f = await fixture();
    registerCleanup(f.close);
    const first = await f.authorize("target");
    if (first.kind !== "response" || !("code" in first.response.parameters)) throw new Error("Code required");
    const original = await f.state.readCode("target", first.response.parameters.code);
    const renewed = await f.authorize("target");
    if (renewed.kind !== "response" || !("code" in renewed.response.parameters)) throw new Error("Code required");
    const second = await f.state.readCode("target", renewed.response.parameters.code);
    expect(second!.clientSessionId).toBe(original!.clientSessionId);
    await f.operations.run(async (operation) => {
      const sessions = f.kernel.forOperation(operation);
      const target = await sessions.resolveClientSessionForUse({
        clientId: "target",
        userSessionId: original!.userSessionId,
        clientSessionId: original!.clientSessionId,
      });
      if (target.status !== "resolved") throw new Error("ClientSession required");
      expect(await revokeClient(f.db, target.value.clientSession.clientSessionId)).toMatchObject({
        clientSessionsTerminated: 1,
      });
    });
    const reopened = await f.authorize("target");
    if (reopened.kind !== "response" || !("code" in reopened.response.parameters)) throw new Error("Code required");
    const replacement = await f.state.readCode("target", reopened.response.parameters.code);
    expect(replacement!.clientSessionId).not.toBe(original!.clientSessionId);
    const retained = await f.state.readCode("target", first.response.parameters.code);
    expect(retained).toEqual(original);
    expect(original!.expiresAt).toBeLessThanOrEqual(f.root.observation.userSession.expiresAt);
  });
});

const pg = useDrizzlePostgresTestHarness();
test("OIDC completion keeps QR and guard independently, preserves reauthentication and never rounds maxAge", async () => {
  const { db } = pg();
  const state = createOidcState(db);
  const issuer = "https://issuer.example";
  const guard = digest("guard").toString("hex"),
    qr = digest("qr").toString("hex");
  for (const reauth of [false, true]) {
    const handle = randomHandle(),
      binding = randomHandle();
    const key = { handleDigest: digest(handle), browserDigest: digest(binding), kind: "oidc_cont" as const };
    const payload = {
      authorization: { issuer, maxAge: Number.MAX_SAFE_INTEGER },
      ...(reauth ? { reauthFrom: { userSessionId: randomUUID() } } : {}),
    };
    await saveTransientState(db, { ...key, payload, ttlSeconds: 60 });
    const read = () => readTransientState(db, key);
    const initial = await read();
    const update = (proof: { kind: "guard" | "qr"; digest: string } | { kind: "existing" }) =>
      state.updateCompletion(handle, binding, issuer, proof);
    expect(await state.updateCompletion(handle, binding, "other", { kind: "existing" })).toBe(false);
    expect(await update({ kind: "guard", digest: guard })).toBe(true);
    expect((await read())?.completionDigest).toBe(guard);
    expect(await update({ kind: "existing" })).toBe(true);
    expect((await read())?.completionDigest).toBe(reauth ? guard : null);
    await Promise.all([update({ kind: "guard", digest: guard }), update({ kind: "qr", digest: qr })]);
    expect((await read())?.completionDigest).toBe(`qr:${qr}:${guard}`);
    await update({ kind: "existing" });
    expect(await read()).toMatchObject({
      payload,
      expiresAt: initial?.expiresAt,
      completionDigest: `qr:${qr}:${reauth ? guard : ""}`,
    });
    expect(await consumeTransientState(db, key)).not.toBeNull();
    expect(await update({ kind: "existing" })).toBe(false);
  }
});
