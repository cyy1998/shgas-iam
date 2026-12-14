import { expect, test } from "bun:test";
import { revokeClientSession as revokeClient } from "@backend/identity/session-kernel/postgres";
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
