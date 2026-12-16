import { beforeEach, expect, test } from "bun:test";
import {
  ClientSnapshotUnavailableError,
  createClientSecretAuthenticator,
  createClientSnapshots,
} from "@backend/identity/client-snapshot";
import { testSsoPeppers } from "@backend/platform/db/testing/seed";
import { ClientStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import type Redis from "ioredis";

const harness = useExclusiveRedisTestHarness();
let redis: Redis;
let observer: Redis;
beforeEach(async () => {
  const scope = await harness().openScope("client-snapshot", ["redis", "observer"]);
  ({ redis, observer } = scope.clients);
});

const code = "portal";
const clientKey = "client-cache:v1:client:portal";
const client = {
  clientCode: code,
  clientName: "Application",
  status: ClientStatus.Enable,
  ssoEnabled: false,
  ssoConfig: null,
  admissionEnabled: false,
  admissionFilter: null,
};

function fixture() {
  let clientRow: unknown = { ...client, secret: "internal-secret" };
  const source = {
    loadClient: async () => clientRow,
  };
  return {
    source,
    setClient(value: unknown) {
      clientRow = value;
    },
  };
}

test("public configuration snapshots retain a 30s TTL", async () => {
  const f = fixture();
  const { client: reader, gate } = createClientSnapshots({ redis, source: f.source });
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
  f.setClient(null);
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
  expect(await gate.acquire(code)).toEqual({
    kind: "present",
    value: { clientCode: code, status: ClientStatus.Enable },
  });
  const ttl = await observer.pttl(clientKey);
  expect(ttl).toBeGreaterThan(28_000);
  expect(ttl).toBeLessThanOrEqual(30_000);
});

test("an absent entry is cached and gives way to a new source row at expiration", async () => {
  const f = fixture();
  f.setClient(null);
  const snapshots = createClientSnapshots({ redis, source: f.source, ttlSeconds: 1 });
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });
  f.setClient(client);
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });

  await waitForCondition(async () => (await observer.exists(clientKey)) === 0, {
    timeoutMs: 3_000,
    description: "absent Snapshot entry to expire",
  });
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "present", value: client });
});

test.each([
  "broken JSON",
  JSON.stringify({ kind: "present", value: { clientCode: code } }),
  JSON.stringify({ kind: "present", value: { ...client, clientCode: "different-client" } }),
])("a corrupt or mismatched ordinary entry is replaced with the source result", async (payload) => {
  await redis.set(clientKey, payload, "EX", 30);
  const f = fixture();
  const { client: reader } = createClientSnapshots({ redis, source: f.source });
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
  f.setClient(null);
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
});

test("invalidation removes the public snapshot before the next read", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  await snapshots.client.acquire(code);
  f.setClient(null);

  await createClientSnapshots({ redis: observer, source: f.source }).invalidateClient(code);
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });
});

test("a closed Redis connection falls back to the source and invalidation reports a safe warning", async () => {
  const f = fixture();
  const warnings: unknown[] = [];
  const snapshots = createClientSnapshots({
    redis,
    source: f.source,
    logger: { warn: (fields, message) => warnings.push({ fields, message }) },
  });
  const live = createClientSnapshots({ redis: observer, source: f.source });
  await live.client.acquire(code);
  redis.disconnect();
  f.setClient({ ...client, status: ClientStatus.Maintenance });

  await snapshots.invalidateClient(code);
  expect(warnings).toEqual([{ fields: { clientCode: code }, message: "Client Snapshot invalidation failed" }]);
  expect(await snapshots.client.acquire(code)).toMatchObject({
    kind: "present",
    value: { status: ClientStatus.Maintenance },
  });
  expect(await live.client.acquire(code)).toEqual({ kind: "present", value: client });
});

test("invalid or failed source reads surface the retryable Snapshot error", async () => {
  const snapshots = createClientSnapshots({
    redis,
    source: {
      async loadClient() {
        throw new Error("database unavailable");
      },
    },
  });
  expect(await captureRejection(snapshots.client.acquire(code))).toBeInstanceOf(ClientSnapshotUnavailableError);
  const auth = createClientSecretAuthenticator(
    {
      async loadActiveSlots() {
        throw new Error("database unavailable");
      },
      async recordPreviousSlotUsed() {},
    },
    testSsoPeppers,
  );
  expect(await captureRejection(auth.authenticate(code, "secret"))).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(await observer.exists(clientKey)).toBe(0);
});
