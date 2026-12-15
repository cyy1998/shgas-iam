import type { ZodType } from "zod";
import { type ClientSnapshotRedis, DEFAULT_TTL_SECONDS } from "./contract";

export type GenericClientCacheRedis = ClientSnapshotRedis;

export interface GenericClientCacheIdentity {
  readonly clientCode: string;
  readonly clientSecret: string;
}

type LookupKind = "code" | "secret";

interface GenericClientCacheSource<T> {
  getClientByCode: (code: string) => Promise<T | null>;
  getClientBySecret: (secret: string) => Promise<T | null>;
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?(?:Z|[+-]\d{2}:\d{2})$/;

function cacheKey(kind: LookupKind, value: string) {
  return `client-cache:v1:${kind}:${value}`;
}

export function clientKeys(client: GenericClientCacheIdentity) {
  return [cacheKey("code", client.clientCode), cacheKey("secret", client.clientSecret)];
}

function matches(client: GenericClientCacheIdentity, kind: LookupKind, value: string) {
  return (kind === "code" ? client.clientCode : client.clientSecret) === value;
}

function decode<T>(schema: ZodType<T>, payload: string) {
  let value: unknown;
  try {
    value = JSON.parse(payload, (key, field: unknown) =>
      (key === "createTime" || key === "updateTime") && typeof field === "string" && ISO_DATE.test(field)
        ? new Date(field)
        : field,
    );
  } catch {
    return null;
  }
  const parsed = schema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function createGenericClientCache<T extends GenericClientCacheIdentity>({
  redis,
  source,
  schema,
  ttlSeconds = DEFAULT_TTL_SECONDS,
}: {
  redis: GenericClientCacheRedis;
  source: GenericClientCacheSource<T>;
  schema: ZodType<T>;
  ttlSeconds?: number;
}) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0)
    throw new RangeError("Generic Client cache TTL must be a positive safe integer");

  async function read(kind: LookupKind, value: string, load: () => Promise<T | null>): Promise<T | null> {
    const key = cacheKey(kind, value);
    let payload: string | null = null;
    try {
      payload = await redis.get(key);
    } catch {
      // Redis command errors can include the Internal API Secret.
    }
    if (payload !== null) {
      const cached = decode(schema, payload);
      if (cached && matches(cached, kind, value)) return cached;
      try {
        await redis.del(key);
      } catch {
        // A malformed or mismatched entry is a cache miss.
      }
    }
    let current: T | null;
    try {
      current = await load();
    } catch {
      // Database query errors can carry bound parameters, including the Internal API Secret.
      throw new Error("Generic Client lookup failed");
    }
    if (current === null) return null;
    if (!matches(current, kind, value)) throw new Error("Generic Client source lookup returned a mismatched identity");

    try {
      const encoded = JSON.stringify(current);
      await Promise.allSettled(clientKeys(current).map(async (alias) => redis.set(alias, encoded, "EX", ttlSeconds)));
    } catch {
      // Return the source result even if it could not be cached.
    }
    return current;
  }

  return {
    getClientByCode: (code: string) => read("code", code, () => source.getClientByCode(code)),
    getClientBySecret: (secret: string) => read("secret", secret, () => source.getClientBySecret(secret)),
  };
}

export function createGenericClientCacheInvalidation({ redis }: { redis: GenericClientCacheRedis }) {
  async function invalidate(...clients: GenericClientCacheIdentity[]) {
    const keys = [...new Set(clients.flatMap(clientKeys))];
    try {
      await redis.del(...keys);
    } catch {
      // Cached aliases expire even when deletion fails.
    }
  }
  return {
    invalidateClient: (client: GenericClientCacheIdentity) => invalidate(client),
    invalidateUpdatedClient: (oldClient: GenericClientCacheIdentity, newClient: GenericClientCacheIdentity) =>
      invalidate(oldClient, newClient),
  };
}
