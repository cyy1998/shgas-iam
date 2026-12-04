import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { createJobProducerResources, createJobWakeUpProducer } from "@backend/documents/jobs/producer";
import { captureRejection } from "@iam/test-support/assertions";
import { createExclusiveRedisTestHarness, parseDedicatedRedisTestUrl } from "@iam/test-support/external-test-resources";

const wakeUpTimeoutMs = 150;
const deadlineMs = 600;
const loopback = "127.0.0.1";

test.each(["initial-connect", "after-ready"] as const)("bounds a wake-up when Redis goes silent %s", async (phase) => {
  const redis = createExclusiveRedisTestHarness();
  const upstream = parseDedicatedRedisTestUrl({ name: "IAM_TEST_REDIS_URL", value: redis.url });
  const proxy = await createRedisReplyGate(phase === "after-ready" ? upstream : undefined);
  redis.registerStopExecutor(proxy.close);
  try {
    const resources = createJobProducerResources<{ id: number }, "wake">({
      name: "silent-wakeup",
      prefix: `iam:test:${randomUUID()}`,
      redis: { ...upstream, host: loopback, port: proxy.port },
      wakeUpTimeoutMs,
      onError() {},
    });
    redis.registerStopExecutor(resources.close);
    const producer = createJobWakeUpProducer(resources.queue, { label: "Test", wakeUpTimeoutMs });
    let originalSocket: Socket | undefined;
    const signal = AbortSignal.timeout(2_000);
    if (phase === "after-ready") {
      await resources.queue.waitUntilReady();
      originalSocket = proxy.silenceReplies();
    }

    const bytesBeforeWake = proxy.bytesReceived();
    const started = performance.now();
    const failure = await captureRejection(producer.enqueue("wake", [{ id: 1 }]));
    expect(performance.now() - started).toBeLessThan(deadlineMs);
    expect(failure).toMatchObject({ name: "JobWakeUpTimeoutError" });
    expect(proxy.bytesReceived()).toBeGreaterThan(bytesBeforeWake);
    if (originalSocket && !originalSocket.closed) await once(originalSocket, "close", { signal });
    if (originalSocket) expect(originalSocket.closed).toBe(true);
  } finally {
    await redis.reset();
  }
});

async function createRedisReplyGate(upstream?: { host: string; port: number }) {
  const clients = new Set<Socket>();
  let silent = upstream === undefined;
  let received = 0;
  const server = createServer((client) => {
    clients.add(client);
    client.on("error", () => client.destroy());
    client.on("close", () => clients.delete(client));
    const remote = upstream ? connect(upstream) : undefined;
    remote?.on("error", () => client.destroy());
    remote?.on("close", () => client.destroy());
    client.on("close", () => remote?.destroy());
    client.on("data", (chunk) => {
      received += chunk.length;
      remote?.write(chunk);
    });
    remote?.on("data", (chunk) => {
      if (!silent) client.write(chunk);
    });
  });
  const listening = once(server, "listening");
  server.listen(0, loopback);
  await listening;
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Redis reply gate requires a TCP address");
  return {
    port: address.port,
    bytesReceived: () => received,
    silenceReplies() {
      const [original] = clients;
      if (!original) throw new Error("No Redis connection reached the reply gate");
      silent = true;
      return original;
    },
    async close() {
      const closed = once(server, "close");
      server.close();
      for (const client of clients) client.destroy();
      await closed;
    },
  };
}
