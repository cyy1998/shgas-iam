import Redis from "ioredis";
import type { RedisConfig } from "./config";

export function createOwnedRedisClient(config: RedisConfig) {
  return new Redis({
    host: config.host,
    port: config.port,
    password: config.password,
    username: config.username,
    db: config.db,
    // Keep HTTP failures bounded by the established retry budget, independent of ioredis defaults.
    commandTimeout: 3_000,
    maxRetriesPerRequest: 20,
    retryStrategy: (times) => Math.min(times * 50, 2_000),
  });
}
