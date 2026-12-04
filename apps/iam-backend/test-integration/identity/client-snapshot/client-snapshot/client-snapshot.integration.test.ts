import { beforeEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { ClientSnapshotUnavailableError } from "@backend/identity/client-snapshot";
import { createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createClientSecretAuthenticator } from "@backend/identity/client-snapshot/credentials";
import {
  createClientSnapshotMaintenance,
  createClientSnapshotVerifier,
} from "@backend/identity/client-snapshot/maintenance";
import {
  clientSnapshotKeys,
  createClientSnapshotMaintenanceTestFixture,
} from "@backend/identity/client-snapshot/testing";
import { ClientStatus } from "@iam/contracts-core";
import { captureRejection, createDeferredLatch } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import type Redis from "ioredis";

let redis: Redis;
const harness = useExclusiveRedisTestHarness();
beforeEach(async () => {
  const scope = await harness().openScope("client-snapshot", ["redis"]);
  redis = scope.clients.redis;
});

function trackRedis(client: Redis) {
  harness().registerClient(client);
  return client;
}
function fixture() {
  const code = `snapshot-${randomUUID()}`;
  let ordinary: unknown = {
    clientCode: code,
    clientName: "Application",
    status: ClientStatus.Enable,
    ssoEnabled: false,
    ssoConfig: null,
    admissionEnabled: false,
    admissionFilter: null,
    secret: "SECRET-SENTINEL",
  };
  let secret: unknown = {
    secret: "current",
    admissionEnabled: true,
    admissionFilter: { field: "userType", op: "eq", value: "正式员工" },
    credentialId: randomUUID(),
    updatedAt: new Date().toISOString(),
    control: "PRIVATE",
  };
  let clientLoads = 0;
  let secretLoads = 0;
  const source = {
    async loadClient() {
      clientLoads++;
      return ordinary;
    },
    async loadCredential() {
      secretLoads++;
      return secret;
    },
  };
  return {
    code,
    source,
    setClient(value: unknown) {
      ordinary = value;
    },
    setSecret(value: unknown) {
      secret = value;
    },
    counts: () => ({ clientLoads, secretLoads }),
  };
}
test("ordinary cold/warm serializer strips sensitive source fields, gate shares actual reader, negative TTL differs", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  const [cold, gate, credential] = await Promise.all([
    snapshots.client.acquire(f.code),
    snapshots.gate.acquire(f.code),
    snapshots.credential.acquire(f.code),
  ]);
  expect(cold).toEqual({
    kind: "present",
    value: {
      clientCode: f.code,
      clientName: "Application",
      status: ClientStatus.Enable,
      ssoEnabled: false,
      ssoConfig: null,
      admissionEnabled: false,
      admissionFilter: null,
    },
  });
  expect(gate).toEqual({
    kind: "present",
    value: { clientCode: f.code, status: ClientStatus.Enable },
  });
  expect(credential.kind).toBe("present");
  expect(JSON.stringify(credential)).not.toContain("PRIVATE");
  expect(JSON.stringify(credential)).not.toContain("admission");
  const warm = await snapshots.client.acquire(f.code);
  expect(warm).toEqual(cold);
  expect(f.counts()).toEqual({ clientLoads: 1, secretLoads: 1 });
  const keys = clientSnapshotKeys(f.code);
  const presentTtl = await redis.pttl(keys.payloads[0]);
  expect(presentTtl).toBeGreaterThan(28_000);
  f.setClient(null);
  f.setSecret(null);
  await snapshots.invalidateClient(f.code);
  const absent = await snapshots.client.acquire(f.code);
  expect(absent).toEqual({ kind: "absent" });
  const absentTtl = await redis.pttl(keys.payloads[0]);
  expect(absentTtl).toBeGreaterThan(1_000);
  expect(absentTtl).toBeLessThanOrEqual(3_000);
  const secretAbsent = await snapshots.credential.acquire(f.code);
  expect(secretAbsent).toEqual({ kind: "absent" });
  expect(cold.kind).toBe("present");
});

test("credential authentication after unified invalidation accepts only the current Secret and returns safe identity", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  const authenticator = createClientSecretAuthenticator(snapshots.credential);
  const original = await snapshots.client.acquire(f.code);
  const accepted = await authenticator.authenticate(f.code, "current");
  expect(accepted).toMatchObject({ clientCode: f.code });

  const credentialId = randomUUID();
  const updatedAt = "2026-11-08T00:00:00.000Z";
  f.setSecret({ secret: "replacement", credentialId, updatedAt });
  f.setClient({
    clientCode: f.code,
    clientName: "Application",
    status: ClientStatus.Maintenance,
    ssoEnabled: false,
    ssoConfig: null,
    admissionEnabled: false,
    admissionFilter: null,
  });
  await snapshots.invalidateClient(f.code);

  const oldCredential = await authenticator.authenticate(f.code, "current");
  const newCredential = await authenticator.authenticate(f.code, "replacement");
  const current = await snapshots.client.acquire(f.code);
  expect(oldCredential).toBeNull();
  expect(newCredential).toEqual({ clientCode: f.code, credentialId, updatedAt });
  expect(original).toMatchObject({ kind: "present", value: { status: ClientStatus.Enable } });
  expect(current).toMatchObject({ kind: "present", value: { status: ClientStatus.Maintenance } });
});

test.each([{ fields: ["clientName"] }, { fields: ["admissionEnabled", "admissionFilter"] }])(
  "an ordinary payload missing %j reloads the current snapshot without changing the credential cache",
  async ({ fields }) => {
    const f = fixture();
    const snapshots = createClientSnapshots({ redis, source: f.source });
    await snapshots.client.acquire(f.code);
    const credential = await snapshots.credential.acquire(f.code);
    const keys = clientSnapshotKeys(f.code);
    const oldPayload = await redis.get(keys.payloads[0]);
    if (!oldPayload) throw new Error("Missing ordinary cache fixture");
    const legacy = JSON.parse(oldPayload);
    for (const field of fields) delete legacy.snapshot.value[field];
    await redis.set(keys.payloads[0], JSON.stringify(legacy));
    const admissionFilter = { field: "userType", op: "eq", value: "正式员工" };
    f.setClient({
      clientCode: f.code,
      clientName: "",
      status: ClientStatus.Enable,
      ssoEnabled: false,
      ssoConfig: null,
      admissionEnabled: true,
      admissionFilter,
    });

    const current = await snapshots.client.acquire(f.code);
    expect(current).toMatchObject({
      kind: "present",
      value: { clientName: "", admissionEnabled: true, admissionFilter },
    });
    expect(await snapshots.client.acquire(f.code)).toEqual(current);
    expect(await snapshots.credential.acquire(f.code)).toEqual(credential);
    expect(f.counts()).toEqual({ clientLoads: 2, secretLoads: 1 });
  },
);

test("injected TTL expires and invalidation does not replace an already accepted observation", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({
    redis,
    source: f.source,
    presentTtlMs: 40,
    absentTtlMs: 20,
  });
  const original = await snapshots.client.acquire(f.code);
  await new Promise((resolve) => setTimeout(resolve, 65));
  f.setClient(null);
  const current = await snapshots.client.acquire(f.code);
  expect(current.kind).toBe("absent");
  expect(original.kind).toBe("present");
});

test.each([
  { kind: "client", cache: "warm" },
  { kind: "client", cache: "negative" },
  { kind: "gate", cache: "warm" },
  { kind: "gate", cache: "bad-control" },
  { kind: "credential", cache: "warm" },
  { kind: "credential", cache: "bad-payload" },
] as const)(
  "$kind $cache: invalidation separates new acquisition from a delayed Redis read",
  async ({ kind, cache }) => {
    const f = fixture();
    if (cache === "negative") {
      f.setClient(null);
      f.setSecret(null);
    }
    const reached = createDeferredLatch();
    const resume = createDeferredLatch();
    let delay = false;
    const snapshots = createClientSnapshots({
      source: f.source,
      redis: {
        async eval(script, count, ...args) {
          const result = await redis.eval(script, count, ...args);
          if (delay) {
            delay = false;
            reached.release();
            await resume.wait();
          }
          return result;
        },
      },
    });
    const original = await snapshots[kind].acquire(f.code);
    const keys = clientSnapshotKeys(f.code);
    if (cache === "bad-payload") await redis.set(keys.payloads[1], "bad");
    if (cache === "bad-control") await redis.hset(keys.control, "schemaVersion", "bad");
    const independent = trackRedis(redis.duplicate({ lazyConnect: true }));
    await independent.connect();
    delay = true;
    const a = snapshots[kind].acquire(f.code);
    let b:
      | ReturnType<typeof snapshots.client.acquire>
      | ReturnType<typeof snapshots.credential.acquire>
      | ReturnType<typeof snapshots.gate.acquire>
      | undefined;
    try {
      await Promise.race([reached.wait(), a]);
      f.setClient({
        clientCode: f.code,
        clientName: "Application",
        status: ClientStatus.Maintenance,
        ssoEnabled: false,
        ssoConfig: null,
        admissionEnabled: false,
        admissionFilter: null,
      });
      f.setSecret({
        secret: "replacement",
        credentialId: randomUUID(),
        updatedAt: new Date().toISOString(),
      });
      await createClientSnapshots({ redis: independent, source: f.source }).invalidateClient(f.code);
      b = snapshots[kind].acquire(f.code);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const completed = await Promise.race([
        b.then(() => true),
        new Promise<false>((resolve) => {
          timer = setTimeout(resolve, 500, false);
        }),
      ]);
      clearTimeout(timer);
      expect(completed).toBe(true);
      const current = await b;
      expect(current).toMatchObject(
        kind === "credential"
          ? { kind: "present", value: { secret: "replacement" } }
          : { kind: "present", value: { status: ClientStatus.Maintenance } },
      );
      resume.release();
      const accepted = await a;
      expect(accepted).toEqual(cache === "warm" || cache === "negative" ? original : current);
    } finally {
      resume.release();
      await Promise.allSettled([a, ...(b ? [b] : [])]);
    }
  },
);

for (const kind of ["client", "credential"] as const) {
  test(`${kind} singleflight, successful invalidation and bootstrap ABA reject late refill`, async () => {
    const f = fixture();
    const snapshots = createClientSnapshots({ redis, source: f.source });
    await snapshots[kind].acquire(f.code);
    const keys = clientSnapshotKeys(f.code);
    const epoch = await redis.hget(keys.control, "epoch");
    await redis.unlink(...keys.payloads);
    const reached = createDeferredLatch();
    const resume = createDeferredLatch();
    const method = kind === "client" ? "loadClient" : "loadCredential";
    const load = f.source[method];
    let delayed = true;
    f.source[method] = async () => {
      const row = await load();
      if (delayed) {
        delayed = false;
        reached.release();
        await resume.wait();
      }
      return row;
    };
    const a = snapshots[kind].acquire(f.code);
    const b = snapshots[kind].acquire(f.code);
    await Promise.race([reached.wait(), a]);
    f.setClient(null);
    f.setSecret(null);
    await redis.unlink(keys.control);
    const other = createClientSnapshots({ redis, source: f.source });
    await other[kind].acquire(f.code);
    const nextEpoch = await redis.hget(keys.control, "epoch");
    expect(nextEpoch).not.toBe(epoch);
    resume.release();
    const results = await Promise.all([a, b]);
    expect(results).toEqual([{ kind: "absent" }, { kind: "absent" }]);
    expect(kind === "client" ? f.counts().clientLoads : f.counts().secretLoads).toBe(3);
  });
}

test("each CAS conflict retries complete acquisition once, exhaustion is unavailable", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  const load = f.source.loadClient;
  f.source.loadClient = async () => {
    const value = await load();
    await snapshots.invalidateClient(f.code);
    return value;
  };
  const error = await captureRejection(snapshots.client.acquire(f.code));
  expect(error).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(f.counts().clientLoads).toBe(2);
  const keys = clientSnapshotKeys(f.code);
  const payload = await redis.get(keys.payloads[0]);
  expect(payload).toBeNull();
});

test("bad payload rebuilds; bad control clears both payloads; Redis failure never falls through to source", async () => {
  const f = fixture();
  const snapshots = createClientSnapshots({ redis, source: f.source });
  await snapshots.client.acquire(f.code);
  await snapshots.credential.acquire(f.code);
  const keys = clientSnapshotKeys(f.code);
  await redis.set(keys.payloads[0], "bad");
  const rebuilt = await snapshots.client.acquire(f.code);
  expect(rebuilt.kind).toBe("present");
  const payload = JSON.parse((await redis.get(keys.payloads[0]))!);
  payload.snapshot.value.clientCode = "different-client";
  await redis.set(keys.payloads[0], JSON.stringify(payload));
  const identityRebuilt = await snapshots.client.acquire(f.code);
  expect(identityRebuilt).toMatchObject({ kind: "present", value: { clientCode: f.code } });
  await redis.unlink(keys.control);
  await redis.set(keys.control, "bad");
  await snapshots.client.acquire(f.code);
  const removed = await redis.exists(keys.payloads[1]);
  expect(removed).toBe(0);
  for (const generation of ["00", "999999999999999999999999"]) {
    await redis.hset(keys.control, "generation", generation);
    await snapshots.invalidateClient(f.code);
    const recovered = await snapshots.client.acquire(f.code);
    expect(recovered.kind).toBe("present");
  }
  const disconnected = trackRedis(
    redis.duplicate({
      lazyConnect: true,
      maxRetriesPerRequest: 0,
      retryStrategy: () => null,
    }),
  );
  await disconnected.connect();
  const ended = once(disconnected, "end");
  disconnected.disconnect();
  await ended;
  const before = f.counts();
  const unavailable = createClientSnapshots({
    redis: disconnected,
    source: f.source,
  });
  const error = await captureRejection(unavailable.client.acquire(f.code));
  expect(error).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(f.counts()).toEqual(before);
});

test("rejects an ordinary source row for a different Client without caching it", async () => {
  const f = fixture();
  const row = await f.source.loadClient();
  if (typeof row !== "object" || row === null) throw new Error("Expected a Client source row");
  f.setClient({ ...row, clientCode: "different-client" });
  const { client } = createClientSnapshots({ redis, source: f.source });

  expect(await captureRejection(client.acquire(f.code))).toBeInstanceOf(ClientSnapshotUnavailableError);
  expect(await redis.get(clientSnapshotKeys(f.code).payloads[0])).toBeNull();
  f.setClient(row);
  expect(await client.acquire(f.code)).toMatchObject({ kind: "present", value: { clientCode: f.code } });
});

test("restore maintenance requires stopped protocol traffic before inspecting or removing keys", async () => {
  const f = fixture();
  await createClientSnapshots({ redis, source: f.source }).client.acquire(f.code);
  const maintenance = createClientSnapshotMaintenance(redis);
  const verifier = createClientSnapshotVerifier(redis);
  const [key] = clientSnapshotKeys(f.code).payloads;
  const before = await redis.get(key);

  const unconfirmed = { protocolTrafficStopped: false };
  await captureRejection(Reflect.apply(maintenance.repairAllAfterRedisRestore, undefined, [unconfirmed]));
  await captureRejection(Reflect.apply(verifier.verifyAllAfterRedisRestore, undefined, [unconfirmed]));
  expect(before).not.toBeNull();
  expect(await redis.get(key)).toBe(before);
});

test("targeted and full repair preserve non-target data, independent scan-only verifier reports restored inventory", async () => {
  const f = fixture();
  const other = fixture();
  const maintenance = createClientSnapshotMaintenance(redis);
  const verifier = createClientSnapshotVerifier({
    scan: (...args) => redis.scan(...args),
  });
  const empty = await verifier.verifyAllAfterRedisRestore({ protocolTrafficStopped: true });
  expect(empty.matchingKeys).toBe(0);
  const snapshots = createClientSnapshots({ redis, source: f.source });
  const otherSnapshots = createClientSnapshots({ redis, source: other.source });
  await snapshots.client.acquire(f.code);
  await snapshots.credential.acquire(f.code);
  await otherSnapshots.client.acquire(other.code);
  const otherKeys = clientSnapshotKeys(other.code);
  const preserved = await redis.get(otherKeys.payloads[0]);
  await createClientSnapshotMaintenanceTestFixture(redis).seedInvalidClientPayload(f.code);
  await maintenance.repairClient(f.code);
  const afterTarget = await redis.get(otherKeys.payloads[0]);
  expect(afterTarget).toBe(preserved);
  const sentinel = `non-owner:${randomUUID()}`;
  await redis.set(sentinel, "retained");
  const username = `snapshot-verify-${randomUUID()}`;
  const password = randomUUID();
  // ioredis selects the assigned logical database before running the scan-only verifier.
  await redis.acl("SETUSER", username, "on", `>${password}`, "~*", "-@all", "+select", "+scan");
  harness().registerStopExecutor(async () => {
    await redis.acl("DELUSER", username);
  });
  const scanOnly = trackRedis(redis.duplicate({ username, password, lazyConnect: true, enableReadyCheck: false }));
  await scanOnly.connect();
  const restricted = createClientSnapshotVerifier(scanOnly);
  const notEmpty = await restricted.verifyAllAfterRedisRestore({ protocolTrafficStopped: true });
  expect(notEmpty.matchingKeys).toBeGreaterThan(0);
  let unlinked = false;
  const interrupted = createClientSnapshotMaintenance({
    eval: (...args) => redis.eval(...args),
    scan: (...args) => redis.scan(...args),
    async unlink(...keys) {
      if (unlinked) throw new Error("interrupted repair");
      unlinked = true;
      return redis.unlink(...keys);
    },
  });
  const failedRepair = await captureRejection(interrupted.repairAllAfterRedisRestore({ protocolTrafficStopped: true }));
  expect(failedRepair).toBeInstanceOf(Error);
  await maintenance.repairAllAfterRedisRestore({
    protocolTrafficStopped: true,
  });
  const report = await restricted.verifyAllAfterRedisRestore({
    protocolTrafficStopped: true,
  });
  expect(report.matchingKeys).toBe(0);
  const retained = await redis.get(sentinel);
  expect(retained).toBe("retained");
  const recovered = await snapshots.client.acquire(f.code);
  expect(recovered.kind).toBe("present");
});
