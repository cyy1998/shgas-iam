import { z } from "zod";

export const GET_WITH_TIME_LUA =
  "local v=redis.call('GET',KEYS[1]); if not v then return nil end; local t=redis.call('TIME'); return {v,t[1]*1000+math.floor(t[2]/1000)}";

export const GETDEL_WITH_TIME_LUA = `
local value = redis.call('GETDEL', KEYS[1])
if not value then return nil end
local t = redis.call('TIME')
return {value, t[1]*1000 + math.floor(t[2]/1000)}
`;

export const SET_PXAT_NX_LUA = "return redis.call('SET',KEYS[1],ARGV[1],'PXAT',ARGV[2],'NX')";

export const SET_PX_WITH_TIME_NX_LUA = `
local t = redis.call('TIME')
local value = cjson.decode(ARGV[1])
value.expiresAt = t[1]*1000 + math.floor(t[2]/1000) + tonumber(ARGV[2])
return redis.call('SET', KEYS[1], cjson.encode(value), 'PX', ARGV[2], 'NX')
`;

export const CAS_DEL_LUA = `
local value = redis.call('GET', KEYS[1])
if not value then return 'missing' end
if value ~= ARGV[1] then return 'replaced' end
redis.call('DEL', KEYS[1])
return 'removed'
`;

export const CAS_DEL_EXACT_LUA = `
if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
return redis.call('DEL', KEYS[1])
`;

export const CAS_DEL_WITH_TIME_LUA = `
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
`;

const redisValueWithTimeSchema = z.tuple([z.string(), z.number()]);

export function parseRedisValueWithTime(value: unknown) {
  return value === null ? null : redisValueWithTimeSchema.parse(value);
}
