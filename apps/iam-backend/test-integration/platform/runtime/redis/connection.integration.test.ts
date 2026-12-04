import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createOfflineMaintenanceRedis } from "@backend/platform/runtime/maintenance";
import { redisUrlString } from "@backend/platform/runtime/redis/config";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import Redis from "ioredis";

test("closing an HTTP Redis client leaves another client with the same configuration usable", async () => {
  const value = process.env.IAM_TEST_REDIS_URL;
  if (!value) throw new Error("Root-managed Redis test resource is required");
  const config = redisUrlString().parse(value);
  const first = createOwnedRedisClient(config);
  const peer = createOwnedRedisClient(config);
  try {
    await first.ping();
    await peer.ping();
    await first.quit();
    const ping = await peer.ping();
    expect(ping).toBe("PONG");
  } finally {
    first.disconnect();
    peer.disconnect();
  }
});

test("HTTP and maintenance Redis clients authenticate with percent-encoded URL credentials", async () => {
  const value = process.env.IAM_TEST_REDIS_URL;
  if (!value) throw new Error("Root-managed Redis test resource is required");
  const baseUrl = new URL(value);
  await using cleanup = new AsyncDisposableStack();
  const control = new Redis(redisUrlString().parse(value));
  cleanup.defer(async () => void (await control.quit()));
  const firstUser = `iam-test-first-${randomUUID()}`;
  const secondUser = `iam-test-second-${randomUUID()}`;
  const firstPassword = `first:password/@%${randomUUID()}`;
  const secondPassword = `second:password/@%${randomUUID()}`;
  cleanup.defer(async () => void (await control.acl("DELUSER", firstUser, secondUser)));

  function config(username: string, password: string) {
    const url = new URL(baseUrl.href);
    url.username = encodeURIComponent(username);
    url.password = encodeURIComponent(password);
    return redisUrlString().parse(url.href);
  }

  await control.acl("SETUSER", firstUser, "on", `>${firstPassword}`, `>${secondPassword}`, "allcommands", "allkeys");
  await control.acl("SETUSER", secondUser, "on", `>${firstPassword}`, "allcommands", "allkeys");
  const firstConfig = config(firstUser, firstPassword);
  const first = cleanup.adopt(createOwnedRedisClient(firstConfig), (client) => client.disconnect());
  const otherUser = cleanup.adopt(createOwnedRedisClient(config(secondUser, firstPassword)), (client) =>
    client.disconnect(),
  );
  const otherPassword = cleanup.adopt(createOwnedRedisClient(config(firstUser, secondPassword)), (client) =>
    client.disconnect(),
  );
  const identities = await Promise.all([first.call("ACL", "WHOAMI"), otherUser.call("ACL", "WHOAMI")]);
  const alternatePing = await otherPassword.ping();
  expect(identities).toEqual([firstUser, secondUser]);
  expect(alternatePing).toBe("PONG");
  expect(first.options.maxRetriesPerRequest).toBe(20);

  const offline = createOfflineMaintenanceRedis(firstConfig, new AbortController().signal);
  cleanup.defer(() => offline.close());
  await offline.connect();
  const offlineIdentity = await offline.redis.call("ACL", "WHOAMI");
  expect(offlineIdentity).toBe(firstUser);
  expect(offline.redis.options.maxRetriesPerRequest).toBe(0);
  expect(offline.redis.options.enableOfflineQueue).toBe(false);
});
