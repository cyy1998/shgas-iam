import { createHash, randomBytes } from "node:crypto";
import {
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PXAT_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError, createCustomSsoStateRedis } from "./state-redis";

const acceptedSchema = z
  .object({
    clientCode: z.string().min(1),
    redirectUrl: z.url(),
    callbackEndpoint: z.url(),
    redeemer: z.enum(["business", "managed"]),
    state: z.string().optional(),
  })
  .strict();
export type AcceptedAuthorization = z.infer<typeof acceptedSchema>;
export const codeRecordSchema = acceptedSchema
  .extend({
    version: z.literal(1),
    protocol: z.literal("custom_sso"),
    codeId: ContinuationHandleSchema,
    userSessionId: z.uuid(),
    clientSessionId: z.uuid(),
    userSessionInstance: z.uuid(),
    clientSessionInstance: z.uuid(),
    issuedAt: z.number().int().nonnegative(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type CustomSsoCodeRecord = z.infer<typeof codeRecordSchema>;
export const continuationSchema = acceptedSchema
  .extend({ browserDigest: z.string().regex(/^[a-f0-9]{64}$/u), expiresAt: z.number().int().positive() })
  .strict();
export const randomHandle = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const codeLocatorSchema = z.tuple([ContinuationHandleSchema, z.uuid(), z.uuid()]);

export function parseBusinessCode(code: string) {
  if (code.length > 200) return null;
  const parsed = codeLocatorSchema.safeParse(code.split("."));
  if (!parsed.success) return null;
  const [codeId, userSessionId, clientSessionId] = parsed.data;
  return { codeId, userSessionId, clientSessionId };
}

/** All state is owned by this protocol. No legacy namespace or consumed record is read. */
export function createCustomSsoState(redis: CustomSsoStateRedis, namespace: string) {
  const { prefix, execute } = createCustomSsoStateRedis(redis, namespace);
  const codeKey = (clientCode: string, userSessionId: string, clientSessionId: string, codeId: string) =>
    `${prefix}code:${digest(JSON.stringify([clientCode, userSessionId, clientSessionId, codeId]))}`;
  const continuationKey = (handle: string) => `${prefix}continuation:${digest(handle)}`;
  return {
    async consumeCode(record: CustomSsoCodeRecord) {
      const key = codeKey(record.clientCode, record.userSessionId, record.clientSessionId, record.codeId);
      const result = await execute(
        `local v=redis.call('GET',KEYS[1]); if not v then return 'missing' end; if v~=ARGV[1] then return 'changed' end; local t=redis.call('TIME'); if tonumber(ARGV[2])<=t[1]*1000+math.floor(t[2]/1000) then return 'missing' end; redis.call('DEL',KEYS[1]); return 'consumed'`,
        key,
        JSON.stringify(record),
        String(record.expiresAt),
      );
      if (result !== "consumed" && result !== "missing" && result !== "changed")
        throw new CustomSsoStateUnavailableError("corrupt");
      return result;
    },
    async saveCode(record: CustomSsoCodeRecord) {
      const value = codeRecordSchema.parse(record);
      const result = await execute(
        SET_PXAT_NX_LUA,
        codeKey(value.clientCode, value.userSessionId, value.clientSessionId, value.codeId),
        JSON.stringify(value),
        String(value.expiresAt),
      );
      if (result !== "OK") throw new CustomSsoStateUnavailableError();
    },
    async readCode(clientCode: string, code: string) {
      const locator = parseBusinessCode(code);
      if (!locator) return null;
      const { codeId, userSessionId, clientSessionId } = locator;
      const raw = await execute(
        "return redis.call('GET', KEYS[1])",
        codeKey(clientCode, userSessionId, clientSessionId, codeId),
      );
      if (raw === null) return null;
      try {
        const record = codeRecordSchema.parse(JSON.parse(String(raw)));
        if (
          record.clientCode !== clientCode ||
          record.codeId !== codeId ||
          record.userSessionId !== userSessionId ||
          record.clientSessionId !== clientSessionId
        ) {
          throw new Error("Code identity mismatch");
        }
        return record;
      } catch {
        throw new CustomSsoStateUnavailableError("corrupt");
      }
    },
    async saveContinuation(accepted: AcceptedAuthorization, browserBinding: string, ttlSeconds: number) {
      const handle = randomHandle();
      const result = await execute(
        `
local t = redis.call('TIME')
local value = cjson.decode(ARGV[1])
value.expiresAt = t[1]*1000 + math.floor(t[2]/1000) + tonumber(ARGV[2])
local saved = redis.call('SET', KEYS[1], cjson.encode(value), 'PX', ARGV[2], 'NX')
if saved then return 'OK' end
return nil
`,
        continuationKey(handle),
        JSON.stringify({ ...acceptedSchema.parse(accepted), browserDigest: digest(browserBinding) }),
        String(ttlSeconds * 1000),
      );
      if (result !== "OK") throw new CustomSsoStateUnavailableError();
      return handle;
    },
    async readContinuation(handle: string, browserBinding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !browserBinding) return null;
      const raw = await execute(GET_WITH_TIME_LUA, continuationKey(handle));
      try {
        const timedValue = parseRedisValueWithTime(raw);
        if (timedValue === null) return null;
        const [text, now] = timedValue;
        const { browserDigest, ...value } = continuationSchema.parse(JSON.parse(text));
        if (value.expiresAt <= now || browserDigest !== digest(browserBinding)) return null;
        return value;
      } catch {
        throw new CustomSsoStateUnavailableError("corrupt");
      }
    },
    async consumeContinuation(handle: string, browserBinding: string) {
      if (!ContinuationHandleSchema.safeParse(handle).success || !browserBinding) return false;
      const result = await execute(
        `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, value = pcall(cjson.decode, raw)
if not ok or type(value) ~= 'table' or type(value.expiresAt) ~= 'number' or type(value.browserDigest) ~= 'string' then
  return -1
end
local t = redis.call('TIME')
if value.browserDigest ~= ARGV[1] or value.expiresAt <= t[1]*1000 + math.floor(t[2]/1000) then
  return 0
end
return redis.call('DEL', KEYS[1])
`,
        continuationKey(handle),
        digest(browserBinding),
      );
      if (result !== 0 && result !== 1) throw new CustomSsoStateUnavailableError("corrupt");
      return result === 1;
    },
  };
}
