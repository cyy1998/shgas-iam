import { z } from "zod";

export const GET_WITH_TIME_LUA =
  "local v=redis.call('GET',KEYS[1]); if not v then return nil end; local t=redis.call('TIME'); return {v,t[1]*1000+math.floor(t[2]/1000)}";

export const SET_PXAT_NX_LUA = "return redis.call('SET',KEYS[1],ARGV[1],'PXAT',ARGV[2],'NX')";

const redisValueWithTimeSchema = z.tuple([z.string(), z.number()]);

export function parseRedisValueWithTime(value: unknown) {
  return value === null ? null : redisValueWithTimeSchema.parse(value);
}
