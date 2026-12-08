import Redis from "ioredis";
import type { RedisConfig } from "./config";

export type RedisClientConfig = RedisConfig & {
  commandTimeout?: number;
  maxRetriesPerRequest?: number;
};

export function createOwnedRedisClient({
  tls,
  commandTimeout = 3_000,
  maxRetriesPerRequest = 20,
  ...config
}: RedisClientConfig) {
  return new Redis({
    ...config,
    ...(tls ? { tls: {} } : {}),
    commandTimeout,
    maxRetriesPerRequest,
    retryStrategy: (times) => Math.min(times * 50, 2_000),
  });
}
