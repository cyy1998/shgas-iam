import { randomUUID } from "node:crypto";
import { type RedisConfig, redisUrlString } from "@iam/runtime/redis/config";
import Redis from "ioredis";

export const TEST_REDIS_URL_ENV = "IAM_TEST_REDIS_URL";

export interface OwnedTestResourceLifecycle {
  readonly registerCleanup: (cleanup: () => Promise<void> | void) => void;
}

type Cleanup = () => unknown;

export function createTestResourceCleanupStack() {
  const cleanups: Cleanup[] = [];
  let closing: Promise<unknown[]> | undefined;
  const drain = () => (closing ??= Promise.resolve().then(() => collectCleanupFailures(cleanups)));
  return {
    registerCleanup(cleanup: Cleanup) {
      if (closing) throw new Error("Test resource cleanup has already started");
      cleanups.push(cleanup);
    },
    async close() {
      const failures = await drain();
      if (failures.length) throw new AggregateError(failures, "Test resource cleanup failed");
    },
    async cleanupAfterFailure(cause: unknown): Promise<never> {
      const failures = await drain();
      if (failures.length) {
        throw new AggregateError([cause, ...failures], "Test resource initialization and cleanup failed", { cause });
      }
      throw cause;
    },
  };
}

async function collectCleanupFailures(cleanups: readonly Cleanup[]) {
  const failures: unknown[] = [];
  for (const cleanup of cleanups.toReversed()) {
    try {
      await cleanup();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

export function requireExternalTestUrl(input: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly lane: string;
  readonly name: string;
}): string {
  const value = input.environment[input.name]?.trim();
  if (!value) {
    throw new Error(`${input.name} is required for ${input.lane}; provide dedicated disposable test resources`);
  }
  return value;
}

export function parseDedicatedRedisTestUrl(input: {
  readonly name: string;
  readonly value: string;
}): Readonly<RedisConfig> {
  const parsed = redisUrlString().safeParse(input.value);
  if (!parsed.success) throw new Error(`${input.name} ${parsed.error.issues[0]?.message}`);
  return parsed.data;
}

export async function runWithOwnedTestResources<T>(
  body: (lifecycle: OwnedTestResourceLifecycle) => Promise<T>,
): Promise<T> {
  const cleanups: Array<() => Promise<void> | void> = [];
  const failures: unknown[] = [];
  let result: T | undefined;

  try {
    result = await body({
      registerCleanup(cleanup) {
        cleanups.push(cleanup);
      },
    });
  } catch (error) {
    failures.push(error);
  }

  failures.push(...(await collectCleanupFailures(cleanups)));

  if (failures.length === 1) throw failures[0];
  if (failures.length > 1) {
    throw new AggregateError(failures, "Owned test resource lifecycle failed");
  }

  return result as T;
}

export function requireDedicatedRedisTestUrl({
  environment = process.env,
  name = TEST_REDIS_URL_ENV,
}: {
  environment?: Readonly<Record<string, string | undefined>>;
  name?: string;
} = {}) {
  const value = requireExternalTestUrl({ environment, name, lane: "Redis Integration" });
  const selected = parseDedicatedRedisTestUrl({ name, value });
  const normalizeHost = (host: string) => {
    host = host.toLowerCase();
    return host === "localhost" || host === "::1" ? "127.0.0.1" : host;
  };
  for (const [runtimeName, runtimeUrl] of Object.entries(environment)) {
    if (
      !runtimeUrl ||
      runtimeName === name ||
      !/^(?:REDIS_URL|IAM_(?!TEST_)(?:[A-Z_0-9]+_)?REDIS_URL)$/u.test(runtimeName)
    )
      continue;
    const runtime = parseDedicatedRedisTestUrl({ name: runtimeName, value: runtimeUrl });
    if (
      normalizeHost(selected.host) === normalizeHost(runtime.host) &&
      selected.port === runtime.port &&
      selected.db === runtime.db
    )
      throw new Error(`${name} must not identify the same Redis database as ${runtimeName}`);
  }
  return value;
}

/** 仅用于测试独占的 Redis DB，调用方负责登记全部执行者。 */
export async function resetRedisTestDatabase(
  stopExecutors: readonly Cleanup[],
  resolveUrl: () => string = requireDedicatedRedisTestUrl,
) {
  const failures = await collectCleanupFailures(stopExecutors);
  if (failures.length > 0)
    throw new AggregateError(failures, "Exclusive Redis executors failed to stop; database was not reset");

  await runWithOwnedTestResources(async ({ registerCleanup }) => {
    const control = createRedisClient(resolveUrl());
    registerCleanup(() => closeRedisTestClient(control));
    await connectRedis(control);
    await control.flushdb();
  });
}

export function createExclusiveRedisTestHarness(input: Parameters<typeof requireDedicatedRedisTestUrl>[0] = {}) {
  const url = requireDedicatedRedisTestUrl(input);
  const stops: Array<() => Promise<void>> = [];
  let cleaning = false;

  function requireIdle() {
    if (cleaning) throw new Error("Exclusive Redis test harness cleanup is in progress");
  }

  async function clean(operation: () => Promise<void>) {
    requireIdle();
    cleaning = true;
    try {
      await operation();
      stops.length = 0;
    } finally {
      cleaning = false;
    }
  }

  function registerStopExecutor(stop: Cleanup) {
    requireIdle();
    let closing: Promise<void> | undefined;
    const close = () =>
      (closing ??= Promise.resolve().then(async () => {
        await stop();
      }));
    stops.push(close);
    return close;
  }

  async function openScope<Role extends string>(label: string, roles: readonly Role[]) {
    requireIdle();
    const entries = roles.map((role) => [role, createRedisClient(url)] as const);
    const clients = Object.fromEntries(entries) as Record<Role, Redis>;
    const scopeClients = entries.map(([, client]) => client);
    const close = registerStopExecutor(() =>
      runWithOwnedTestResources(async ({ registerCleanup }) => {
        for (const client of scopeClients) registerCleanup(() => closeRedisTestClient(client));
      }),
    );
    const results = await Promise.allSettled(scopeClients.map(connectRedis));
    const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (failures.length > 0) {
      await runWithOwnedTestResources(async ({ registerCleanup }) => {
        registerCleanup(close);
        throw new AggregateError(failures, "Redis test scope setup failed");
      });
    }
    const scopeId = randomUUID();
    const clientId = `${label}-${scopeId.replaceAll("-", "")}`;
    let sequence = 0;
    return {
      clients,
      close,
      keyPrefix: `iam:test:${label}:${scopeId}:`,
      clientCode: (suffix: string) => `${clientId}-${suffix}-${++sequence}`,
    };
  }

  return {
    url,
    openScope,
    registerStopExecutor,
    registerClient(client: Redis) {
      return registerStopExecutor(() => closeRedisTestClient(client));
    },
    async reset(onlyIfUsed = false) {
      requireIdle();
      if (onlyIfUsed && !stops.length) return;
      await clean(() => resetRedisTestDatabase(stops, () => url));
    },
    async close() {
      await clean(() =>
        runWithOwnedTestResources(async ({ registerCleanup }) => {
          for (const stop of stops) registerCleanup(stop);
        }),
      );
    },
  };
}

export async function seedRedisTestSentinels(writer: Redis, prefixes: readonly string[]) {
  const keys: string[] = [];
  for (const prefix of prefixes) {
    const key = `${prefix}${randomUUID()}`;
    await writer.set(key, "sensitive-fixture", "PX", 120_000);
    keys.push(key);
  }
  return keys;
}

function createRedisClient(redisUrl: string) {
  return new Redis(redisUrl, {
    connectTimeout: 2_000,
    enableOfflineQueue: false,
    lazyConnect: true,
    maxRetriesPerRequest: 0,
    retryStrategy: () => null,
  });
}

async function connectRedis(redis: Redis) {
  await redis.connect();
  await redis.ping();
}

export async function closeRedisTestClient(redis: Redis) {
  const { status } = redis;
  if (status === "end") return;
  if (status === "wait" || status === "reconnecting") {
    // ioredis 6 cancels its reconnect timer without emitting "end".
    redis.disconnect();
    return;
  }
  const ended = new Promise<void>((resolve) => redis.once("end", resolve));
  try {
    if (redis.status === "ready") await redis.quit();
  } finally {
    redis.disconnect();
    if (redis.status !== "reconnecting" && redis.status !== "end") await ended;
  }
}
