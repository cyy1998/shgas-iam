import Redis from "ioredis";
import type { RedisConfig } from "../redis/config";

export function createMaintenanceRedis(
  { tls, commandTimeout = 3_000, ...config }: RedisConfig & { commandTimeout?: number },
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const redis = new Redis({
    ...config,
    ...(tls ? { tls: {} } : {}),
    lazyConnect: true,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
    connectTimeout: commandTimeout,
    commandTimeout,
  });
  // ioredis also emits connection errors. The command observes the rejected promise.
  redis.on("error", () => {});
  function close() {
    signal.removeEventListener("abort", close);
    redis.disconnect();
  }
  signal.addEventListener("abort", close, { once: true });
  return {
    redis,
    async connect() {
      signal.throwIfAborted();
      await redis.connect();
      signal.throwIfAborted();
    },
    close,
  };
}
