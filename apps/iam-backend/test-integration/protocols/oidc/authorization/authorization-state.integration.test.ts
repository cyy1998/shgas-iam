import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  digest,
  readTransientState,
  revokeClientSession as revokeClient,
} from "@backend/identity/session-kernel/postgres";
import { protocolTransientStates } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { createOidcState } from "@backend/protocols/oidc/state";
import { randomHandle } from "@backend/protocols/oidc/wire";
import {
  createExclusiveRedisTestHarness,
  runWithOwnedTestResources,
  waitForCondition,
} from "@iam/test-support/external-test-resources";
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
    await f.kernel.run(async (sessions) => {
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

const authorization = {
  issuer: "https://issuer.example",
  clientId: "rp",
  redirectUri: "https://rp.example/cb",
  responseMode: "query" as const,
  scope: "openid",
  prompt: "",
  maxAge: Number.MAX_SAFE_INTEGER,
};

const pg = useDrizzlePostgresTestHarness();
test("only one result binds and a stale reusable snapshot cannot consume it", async () => {
  const { db } = pg();
  const state = createOidcState(db);
  const binding = randomHandle();
  const handle = await state.saveContinuation({ authorization, authentication: { kind: "reusable" } }, binding, 60);
  const initial = await state.readContinuation(handle, binding);
  if (!initial) throw new Error("Expected pending continuation");
  const bind = (id: string) => state.bindSession(handle, binding, initial.saved, id);
  const ids = [randomUUID(), randomUUID()];
  const writes = await Promise.all(ids.map(bind));
  expect(writes.filter(Boolean)).toHaveLength(1);
  const userSessionId = ids[writes.indexOf(true)];
  expect(await bind(randomUUID())).toBe(false);
  expect(await state.consumeContinuation(handle, binding, initial.saved)).toBe(false);
  const completed = await state.readContinuation(handle, binding);
  expect(completed).toMatchObject({
    expiresAt: initial.expiresAt,
    saved: { authorization, authentication: { kind: "authenticated", userSessionId } },
  });
  if (!completed) throw new Error("Expected bound continuation");
  expect(await state.bindSession(handle, binding, completed.saved, randomUUID())).toBe(false);
  expect(await state.consumeContinuation(handle, binding, completed.saved)).toBe(true);
  expect(await bind(randomUUID())).toBe(false);
});

test("legacy login requests are unusable even with a valid binding", async () => {
  const { db } = pg();
  const state = createOidcState(db);
  const binding = randomHandle(),
    handle = randomHandle();
  const key = { handleDigest: digest(handle), browserDigest: digest(binding), kind: "oidc_cont" as const };
  await db.insert(protocolTransientStates).values({
    ...key,
    payload: { authorization, completionDigest: null },
    completionDigest: `qr:${digest("root").toString("hex")}:${digest("guard").toString("hex")}`,
    expiresAt: new Date(Date.now() + 60_000),
  });
  const before = await readTransientState(db, key);
  expect(before).not.toBeNull();
  expect(await state.readContinuation(handle, binding)).toBeNull();
  expect(await readTransientState(db, key)).toEqual(before);
});

test("expired OIDC state cannot be claimed or consumed by requests waiting for a lock", async () => {
  const { db, sql } = pg();
  const state = createOidcState(db);
  const binding = randomHandle();
  const pending = { authorization, authentication: { kind: "reusable" as const } };
  const first = await state.saveContinuation(pending, binding, 1);
  const second = await state.saveContinuation(pending, binding, 1);
  const initial = await state.readContinuation(first, binding);
  if (!initial) throw new Error("Expected pending continuation");
  const { attempts } = await sql.begin(async (tx) => {
    await tx`select handle_digest from protocol_transient_state where kind='oidc_cont' for update`;
    const attempts = Promise.all([
      state.bindSession(first, binding, initial.saved, randomUUID()),
      state.consumeContinuation(second, binding, initial.saved),
    ]);
    await waitForCondition(
      async () => {
        const [row] =
          await tx`select count(*)::int as waiting from pg_stat_activity where pg_backend_pid()=any(pg_blocking_pids(pid))`;
        return row?.waiting === 2;
      },
      { timeoutMs: 2000, intervalMs: 5, description: "both requests reached PostgreSQL" },
    );
    await tx`select pg_sleep(1.05)`;
    return { attempts };
  });
  expect(await attempts).toEqual([false, false]);
});
