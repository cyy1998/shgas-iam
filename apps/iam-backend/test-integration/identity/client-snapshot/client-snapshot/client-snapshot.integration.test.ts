import { beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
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
const credentialKey = "client-cache:v1:credential:portal";
const client = {
  clientCode: code,
  clientName: "Application",
  status: ClientStatus.Enable,
  ssoEnabled: false,
  ssoConfig: null,
  admissionEnabled: false,
  admissionFilter: null,
};
const credential = { secret: "current", credentialId: randomUUID(), updatedAt: new Date().toISOString() };

function fixture() {
  let clientRow: unknown = { ...client, secret: "internal-secret" };
  let credentialRow: unknown = { ...credential, admissionEnabled: true };
  const source = {
    loadClient: async () => clientRow,
    loadCredential: async () => credentialRow,
  };
  return {
    source,
    setClient(value: unknown) {
      clientRow = value;
    },
    setCredential(value: unknown) {
      credentialRow = value;
    },
  };
}

test("ordinary and credential cache hits preserve the projected values and both have a 30s TTL", async () => {
  const f = fixture();
  const { client: reader, credential: credentials, gate } = createClientSnapshots({ redis, source: f.source });
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
  expect(await credentials.acquire(code)).toEqual({ kind: "present", value: credential });
  f.setClient(null);
  f.setCredential(null);
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: client });
  expect(await gate.acquire(code)).toEqual({
    kind: "present",
    value: { clientCode: code, status: ClientStatus.Enable },
  });
  const auth = createClientSecretAuthenticator(credentials);
  expect(await auth.authenticate(code, "current")).toEqual({
    clientCode: code,
    credentialId: credential.credentialId,
    updatedAt: credential.updatedAt,
  });
  expect(await auth.authenticate(code, "wrong")).toBeNull();
  for (const key of [clientKey, credentialKey]) {
    const ttl = await observer.pttl(key);
    expect(ttl).toBeGreaterThan(28_000);
    expect(ttl).toBeLessThanOrEqual(30_000);
  }
});

test("an absent entry is cached and gives way to a new source row at expiration", async () => {
  const f = fixture();
  f.setClient(null);
  f.setCredential(null);
  const snapshots = createClientSnapshots({ redis, source: f.source, ttlSeconds: 1 });
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });
  expect(await snapshots.credential.acquire(code)).toEqual({ kind: "absent" });
  f.setClient(client);
  f.setCredential(credential);
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });
  expect(await snapshots.credential.acquire(code)).toEqual({ kind: "absent" });

  await waitForCondition(async () => (await observer.exists(clientKey, credentialKey)) === 0, {
    timeoutMs: 3_000,
    description: "both absent Snapshot entries to expire",
  });
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "present", value: client });
  expect(await snapshots.credential.acquire(code)).toEqual({ kind: "present", value: credential });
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

test("invalidation removes both ordinary and credential entries before the next read", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  await snapshots.client.acquire(code);
  await snapshots.credential.acquire(code);
  f.setClient(null);
  f.setCredential(null);

  await createClientSnapshots({ redis: observer, source: f.source }).invalidateClient(code);
  expect(await snapshots.client.acquire(code)).toEqual({ kind: "absent" });
  expect(await snapshots.credential.acquire(code)).toEqual({ kind: "absent" });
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
  expect(await snapshots.credential.acquire(code)).toEqual({ kind: "present", value: credential });
  expect(await live.client.acquire(code)).toEqual({ kind: "present", value: client });
});

test("invalid or failed source reads surface the retryable Snapshot error", async () => {
  const snapshots = createClientSnapshots({
    redis,
    source: {
      async loadClient() {
        throw new Error("database unavailable");
      },
      async loadCredential() {
        return { secret: "incomplete" };
      },
    },
  });
  expect(await captureRejection(snapshots.client.acquire(code))).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(await captureRejection(snapshots.credential.acquire(code))).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(await observer.exists(clientKey, credentialKey)).toBe(0);
});

test("a credential cache entry bound to another clientCode is ignored and reloaded from source", async () => {
  await redis.set(
    credentialKey,
    JSON.stringify({ kind: "present", clientCode: "other-client", value: { ...credential, secret: "wrong-secret" } }),
    "EX",
    30,
  );
  const f = fixture();
  const { credential: reader } = createClientSnapshots({ redis, source: f.source });
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: credential });
  f.setCredential(null);
  expect(await reader.acquire(code)).toEqual({ kind: "present", value: credential });
});
