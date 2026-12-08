import {
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PXAT_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";
import { digest, digestSchema, statePrefix } from "./state";

export const tokenRecordSchema = z
  .object({
    issuer: z.url(),
    version: z.literal(1),
    purpose: z.literal("oidc_access"),
    id: z.uuid(),
    digest: digestSchema,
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
const removeResultSchema = z.enum(["removed", "missing", "replaced"]);

const REMOVE_TOKEN_LUA = `
local value = redis.call('GET', KEYS[1])
if not value then return 'missing' end
if value ~= ARGV[1] then return 'replaced' end
redis.call('DEL', KEYS[1])
return 'removed'
`;

export function createOidcTokenState(redis: OidcStateRedis, namespace: string) {
  const prefix = `${statePrefix(namespace)}token:`;
  async function execute(script: string, tokenDigest: string, ...args: string[]) {
    try {
      return await redis.eval(script, 1, `${prefix}${tokenDigest}`, ...args);
    } catch {
      throw new OidcStateUnavailableError();
    }
  }
  return {
    async save(bearer: string, record: OidcTokenRecord) {
      const value = tokenRecordSchema.parse(record);
      if (value.digest !== digest(bearer)) throw new OidcStateUnavailableError("corrupt");
      const result = await execute(SET_PXAT_NX_LUA, value.digest, JSON.stringify(value), String(value.expiresAt));
      if (result !== "OK") throw new OidcStateUnavailableError();
    },
    async remove(bearer: string, record: OidcTokenRecord) {
      const value = tokenRecordSchema.parse(record);
      if (value.digest !== digest(bearer)) throw new OidcStateUnavailableError("corrupt");
      const result = removeResultSchema.safeParse(await execute(REMOVE_TOKEN_LUA, value.digest, JSON.stringify(value)));
      if (!result.success) throw new OidcStateUnavailableError("corrupt");
      return result.data;
    },
    async revokeByDigest(tokenDigest: string) {
      if (!digestSchema.safeParse(tokenDigest).success) throw new OidcStateUnavailableError("corrupt");
      const result = await execute("return redis.call('DEL',KEYS[1])", tokenDigest);
      if (result === 1) return "removed";
      if (result === 0) return "missing";
      throw new OidcStateUnavailableError("corrupt");
    },
    async read(bearer: string) {
      if (!/^oa_[\w-]{43}$/u.test(bearer)) return null;
      const raw = await execute(GET_WITH_TIME_LUA, digest(bearer));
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
