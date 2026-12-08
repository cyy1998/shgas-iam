import Redis from "ioredis";
import type { RedisConfig } from "../redis/config";

/** No runtime defaults, retry queue, PostgreSQL, consumer or HTTP server. */
export function createOfflineMaintenanceRedis({ tls, ...config }: RedisConfig, signal: AbortSignal) {
  const redis = new Redis({
    ...config,
    ...(tls ? { tls: {} } : {}),
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    connectTimeout: 5000,
    commandTimeout: 5000,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
  redis.on("error", () => {});
  const abort = () => redis.disconnect();
  signal.addEventListener("abort", abort, { once: true });
  return {
    redis,
    async connect() {
      signal.throwIfAborted();
      await redis.connect();
      signal.throwIfAborted();
    },
    close() {
      signal.removeEventListener("abort", abort);
      redis.disconnect();
    },
  };
}
