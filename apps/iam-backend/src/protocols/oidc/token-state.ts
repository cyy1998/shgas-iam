import {
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PXAT_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";
import { digest, statePrefix } from "./state";

export const tokenRecordSchema = z
  .object({
    issuer: z.url(),
    version: z.literal(1),
    purpose: z.literal("oidc_access"),
    id: z.uuid(),
    digest: z.string().regex(/^[a-f0-9]{64}$/u),
    clientId: z.string().min(1),
    userSessionId: z.uuid(),
    clientSessionId: z.uuid(),
    userSessionInstance: z.uuid(),
    clientSessionInstance: z.uuid(),
    scope: z.string().min(1),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type OidcTokenRecord = z.infer<typeof tokenRecordSchema>;

export function createOidcTokenState(redis: OidcStateRedis, namespace: string) {
  const prefix = statePrefix(namespace);
  return {
    async save(bearer: string, record: OidcTokenRecord) {
      const value = tokenRecordSchema.parse(record);
      if (value.digest !== digest(bearer)) throw new OidcStateUnavailableError("corrupt");
      try {
        const result = await redis.eval(
          SET_PXAT_NX_LUA,
          1,
          `${prefix}token:${value.digest}`,
          JSON.stringify(value),
          String(value.expiresAt),
        );
        if (result !== "OK") throw new OidcStateUnavailableError();
      } catch {
        throw new OidcStateUnavailableError();
      }
    },
    async read(bearer: string) {
      if (!/^oa_[\w-]{43}$/u.test(bearer)) return null;
      let raw: Awaited<ReturnType<typeof redis.eval>>;
      try {
        raw = await redis.eval(GET_WITH_TIME_LUA, 1, `${prefix}token:${digest(bearer)}`);
      } catch {
        throw new OidcStateUnavailableError();
      }
      try {
        const timedValue = parseRedisValueWithTime(raw);
        if (timedValue === null) return null;
        const [text, now] = timedValue;
        const record = tokenRecordSchema.parse(JSON.parse(text));
        if (record.digest !== digest(bearer) || record.issuedAt > now || record.expiresAt <= record.issuedAt)
          throw new Error("Token integrity failure");
        return record.expiresAt > now ? record : null;
      } catch {
        throw new OidcStateUnavailableError("corrupt");
      }
    },
  };
}
