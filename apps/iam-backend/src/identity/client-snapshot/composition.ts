import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";
import type { ClientSnapshot, ClientSnapshotRedis, ClientSnapshotSource } from "./contract";
import { ClientSnapshotUnavailableError, ClientSnapshotValueSchema, DEFAULT_TTL_SECONDS } from "./contract";
import { clientKeys, type GenericClientCacheIdentity } from "./generic-cache";

export interface ClientSnapshotsOptions {
  readonly redis: ClientSnapshotRedis;
  readonly source: ClientSnapshotSource;
  readonly ttlSeconds?: number;
  readonly logger?: { warn: (fields: { clientCode: string }, message: string) => void };
}

function snapshotKeys(clientCode: string) {
  return [`client-cache:v1:client:${clientCode}`] as const;
}

export function createStrictClientCacheInvalidation({ redis }: { redis: Pick<ClientSnapshotRedis, "del"> }) {
  return async (client: GenericClientCacheIdentity) => {
    await redis.del(...snapshotKeys(client.clientCode), ...clientKeys(client));
  };
}

export function createClientSnapshotInvalidation({ redis, logger }: Pick<ClientSnapshotsOptions, "redis" | "logger">) {
  return async function invalidateClientBestEffort(clientCode: string) {
    try {
      await redis.del(...snapshotKeys(clientCode));
    } catch {
      try {
        logger?.warn({ clientCode }, "Client Snapshot invalidation failed");
      } catch {
        return;
      }
    }
  };
}

export function createClientSnapshots({
  redis,
  source,
  ttlSeconds = DEFAULT_TTL_SECONDS,
  logger,
}: ClientSnapshotsOptions) {
  if (!Number.isSafeInteger(ttlSeconds) || ttlSeconds <= 0)
    throw new RangeError("Snapshot TTL must be a positive safe integer");

  const envelopeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("absent") }),
    z.object({ kind: z.literal("present"), clientCode: ClientCodeSchema, value: ClientSnapshotValueSchema }),
  ]);
  async function acquire(code: string): Promise<ClientSnapshot> {
    ClientCodeSchema.parse(code);
    const [key] = snapshotKeys(code);
    let payload: string | null = null;
    try {
      payload = await redis.get(key);
    } catch {
      // PostgreSQL can serve the read while Redis is unavailable.
    }
    if (payload !== null) {
      const cached = decode(payload, envelopeSchema);
      if (cached && (cached.kind === "absent" || (cached.clientCode === code && cached.value.clientCode === code))) {
        return cached.kind === "absent" ? { kind: "absent" } : { kind: "present", value: cached.value };
      }
      try {
        await redis.del(key);
      } catch {
        // Continue to PostgreSQL even if the corrupt entry cannot be deleted.
      }
    }

    let snapshot: ClientSnapshot;
    let cacheEnvelope: z.infer<typeof envelopeSchema>;
    try {
      const row = await source.loadClient(code);
      if (row === null) {
        snapshot = { kind: "absent" };
        cacheEnvelope = { kind: "absent" };
      } else {
        const value = ClientSnapshotValueSchema.parse(row);
        if (value.clientCode !== code) throw new Error("Client Snapshot source returned a different Client");
        snapshot = { kind: "present", value };
        cacheEnvelope = { kind: "present", clientCode: code, value };
      }
    } catch {
      throw new ClientSnapshotUnavailableError();
    }

    try {
      await redis.set(key, JSON.stringify(cacheEnvelope), "EX", ttlSeconds);
    } catch {
      // The PostgreSQL result is usable even if Redis could not store it.
    }
    return snapshot;
  }
  const client = { acquire };
  return {
    client,
    gate: {
      async acquire(code: string) {
        const observed = await client.acquire(code);
        return observed.kind === "absent"
          ? observed
          : {
              kind: "present" as const,
              value: {
                clientCode: observed.value.clientCode,
                status: observed.value.status,
              },
            };
      },
    },
    invalidateClient: createClientSnapshotInvalidation({ redis, logger }),
  };
}

function decode<T>(payload: string, schema: z.ZodType<T>): T | null {
  try {
    return schema.parse(JSON.parse(payload));
  } catch {
    return null;
  }
}
