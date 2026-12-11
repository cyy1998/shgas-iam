import { createHash } from "node:crypto";
import {
  CAS_DEL_LUA,
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PXAT_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { z } from "zod";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError, createCustomSsoStateRedis } from "./state-redis";

export const tokenRecordSchema = z
  .object({
    version: z.literal(2),
    protocol: z.literal("custom_sso"),
    tokenId: z.uuid(),
    clientCode: z.string().min(1).max(256),
    userSessionId: z.uuid(),
    clientSessionId: z.uuid(),
    userSessionInstance: z.uuid(),
    clientSessionInstance: z.uuid(),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type CustomSsoTokenRecord = z.infer<typeof tokenRecordSchema>;
const readableTokenRecordSchema = z
  .discriminatedUnion("version", [
    tokenRecordSchema.extend({ version: z.literal(1), purpose: z.enum(["business", "managed"]) }),
    tokenRecordSchema,
  ])
  .transform((record): CustomSsoTokenRecord => {
    if (record.version === 2) return record;
    const { purpose: _purpose, ...fields } = record;
    return { ...fields, version: 2 };
  });

export const tokenDigest = (bearer: string) => createHash("sha256").update(bearer).digest("hex");

export function createCustomSsoTokenState(redis: CustomSsoStateRedis, namespace: string) {
  const { prefix, execute } = createCustomSsoStateRedis(redis, namespace);
  const keyPrefix = `${prefix}token:`;
  return {
    keyPrefix,
    async save(bearer: string, input: CustomSsoTokenRecord) {
      const record = tokenRecordSchema.parse(input);
      const result = await execute(
        SET_PXAT_NX_LUA,
        `${keyPrefix}${tokenDigest(bearer)}`,
        JSON.stringify(record),
        String(record.expiresAt),
      );
      if (result !== "OK") throw new CustomSsoStateUnavailableError("corrupt");
    },
    async read(bearer: string) {
      if (bearer.length > 4096 || !bearer || bearer.startsWith("cr_")) return null;
      const raw = await execute(GET_WITH_TIME_LUA, `${keyPrefix}${tokenDigest(bearer)}`);
      try {
        const timedValue = parseRedisValueWithTime(raw);
        if (timedValue === null) return null;
        const [value, now] = timedValue;
        const record = readableTokenRecordSchema.parse(JSON.parse(value));
        if (record.issuedAt > now || record.expiresAt <= record.issuedAt) throw new Error("Token integrity failure");
        if (record.expiresAt <= now) return null;
        return { record, remainingSeconds: Math.max(0, Math.floor((record.expiresAt - now) / 1000)) };
      } catch {
        throw new CustomSsoStateUnavailableError("corrupt");
      }
    },
    async remove(bearer: string, record: CustomSsoTokenRecord) {
      const result = await execute(CAS_DEL_LUA, `${keyPrefix}${tokenDigest(bearer)}`, JSON.stringify(record));
      return z.enum(["removed", "missing", "replaced"]).parse(result);
    },
    async revokeByDigest(digestValue: string) {
      if (!/^[a-f0-9]{64}$/u.test(digestValue)) throw new CustomSsoStateUnavailableError("corrupt");
      const result = await execute("return redis.call('DEL',KEYS[1])", `${keyPrefix}${digestValue}`);
      if (result === 1) return "removed";
      if (result === 0) return "missing";
      throw new CustomSsoStateUnavailableError("corrupt");
    },
  };
}
