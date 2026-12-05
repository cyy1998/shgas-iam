import { ClientCodeSchema } from "@iam/contracts-core";
import { z } from "zod";
import type { ClientSnapshot, ClientSnapshotRedis, ClientSnapshotSource } from "./contract";
import { ClientSnapshotUnavailableError, ClientSnapshotValueSchema, DEFAULT_TTL_SECONDS } from "./contract";
import type { ClientCredentialSource } from "./credentials";
import { ClientCredentialValueSchema } from "./credentials";

type SnapshotKind = "client" | "credential";

function cacheKey(kind: SnapshotKind, clientCode: string) {
  return `client-cache:v1:${kind}:${clientCode}`;
}

export interface ClientSnapshotsOptions {
  readonly redis: ClientSnapshotRedis;
  readonly source: ClientSnapshotSource & ClientCredentialSource;
  readonly ttlSeconds?: number;
  readonly logger?: { warn: (fields: { clientCode: string }, message: string) => void };
}

export function createClientSnapshotInvalidation({ redis, logger }: Pick<ClientSnapshotsOptions, "redis" | "logger">) {
  return async function invalidateClient(clientCode: string) {
    try {
      await redis.del(cacheKey("client", clientCode), cacheKey("credential", clientCode));
    } catch {
      try {
        logger?.warn({ clientCode }, "Client Snapshot invalidation failed");
      } catch {
        // Logging cannot fail a best-effort invalidation.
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

  function reader<T>(
    kind: SnapshotKind,
    schema: z.ZodType<T>,
    load: (code: string) => Promise<unknown>,
    matches: (value: T, code: string) => boolean = () => true,
  ) {
    const envelopeSchema = z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("absent") }),
      z.object({ kind: z.literal("present"), clientCode: ClientCodeSchema, value: schema }),
    ]);
    async function acquire(code: string): Promise<ClientSnapshot<T>> {
      ClientCodeSchema.parse(code);
      const key = cacheKey(kind, code);
      let payload: string | null = null;
      try {
        payload = await redis.get(key);
      } catch {
        // PostgreSQL can serve the read while Redis is unavailable.
      }
      if (payload !== null) {
        const cached = decode(payload, envelopeSchema);
        if (cached && (cached.kind === "absent" || (cached.clientCode === code && matches(cached.value, code)))) {
          return cached.kind === "absent" ? { kind: "absent" } : { kind: "present", value: cached.value };
        }
        try {
          await redis.del(key);
        } catch {
          // Continue to PostgreSQL even if the corrupt entry cannot be deleted.
        }
      }

      let snapshot: ClientSnapshot<T>;
      let cacheEnvelope: z.infer<typeof envelopeSchema>;
      try {
        const row = await load(code);
        if (row === null) {
          snapshot = { kind: "absent" };
          cacheEnvelope = { kind: "absent" };
        } else {
          const value = schema.parse(row);
          if (!matches(value, code)) throw new Error("Client Snapshot source returned a different Client");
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
    return { acquire };
  }

  const client = reader(
    "client",
    ClientSnapshotValueSchema,
    (code) => source.loadClient(code),
    (value, code) => value.clientCode === code,
  );
  const credential = reader("credential", ClientCredentialValueSchema, (code) => source.loadCredential(code));
  return {
    client,
    credential,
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
