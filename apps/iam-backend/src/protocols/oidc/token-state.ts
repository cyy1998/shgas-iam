import {
  CAS_DEL_LUA,
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PXAT_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";
import { statePrefix } from "./state";
import { type OidcTokenRecord, tokenRecordSchema } from "./token-record";
import { digest, digestSchema } from "./wire";

export type { OidcTokenRecord } from "./token-record";

const removeResultSchema = z.enum(["removed", "missing", "replaced"]);
const revokeByDigestResultSchema = z.enum(["removed", "missing", "mismatch", "corrupt"]);
const REVOKE_BY_DIGEST_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 'missing' end
local ok, record = pcall(cjson.decode, raw)
if not ok or type(record) ~= 'table' or type(record.issuer) ~= 'string' then return 'corrupt' end
if record.issuer ~= ARGV[1] then return 'mismatch' end
return redis.call('DEL', KEYS[1]) == 1 and 'removed' or 'missing'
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
    keyPrefix: prefix,
    async save(bearer: string, record: OidcTokenRecord) {
      const value = tokenRecordSchema.parse(record);
      if (value.digest !== digest(bearer)) throw new OidcStateUnavailableError("corrupt");
      const result = await execute(SET_PXAT_NX_LUA, value.digest, JSON.stringify(value), String(value.expiresAt));
      if (result !== "OK") throw new OidcStateUnavailableError();
    },
    async remove(bearer: string, record: OidcTokenRecord) {
      const value = tokenRecordSchema.parse(record);
      if (value.digest !== digest(bearer)) throw new OidcStateUnavailableError("corrupt");
      const result = removeResultSchema.safeParse(await execute(CAS_DEL_LUA, value.digest, JSON.stringify(value)));
      if (!result.success) throw new OidcStateUnavailableError("corrupt");
      return result.data;
    },
    async revokeByDigest(tokenDigest: string, expectedIssuer: string) {
      if (!digestSchema.safeParse(tokenDigest).success || !z.url().safeParse(expectedIssuer).success) {
        throw new OidcStateUnavailableError("corrupt");
      }
      const result = revokeByDigestResultSchema.safeParse(
        await execute(REVOKE_BY_DIGEST_LUA, tokenDigest, expectedIssuer),
      );
      if (!result.success || result.data === "corrupt") throw new OidcStateUnavailableError("corrupt");
      return result.data;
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
