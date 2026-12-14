import {
  CAS_DEL_EXACT_LUA,
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SET_PX_WITH_TIME_NX_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { OidcStateUnavailableError } from "./errors";
import type { OidcStateRedis } from "./state";
import { statePrefix } from "./state";
import { digest, logoutRecordSchema, type OidcLogoutRecord, OidcReturnHandleSchema, randomHandle } from "./wire";
export function createOidcLogoutState(redis: OidcStateRedis, namespace: string) {
  const prefix = `${statePrefix(namespace)}logout:`;
  async function execute(script: string, handle: string, ...args: string[]) {
    try {
      return await redis.eval(script, 1, `${prefix}${digest(handle)}`, ...args);
    } catch {
      throw new OidcStateUnavailableError();
    }
  }
  return {
    async save(
      input: Omit<OidcLogoutRecord, "version" | "expiresAt" | "browserDigest" | "csrfDigest">,
      binding: string,
      ttl: number,
    ) {
      const handle = randomHandle();
      const xsrf = randomHandle();
      const value = { ...input, version: 1, browserDigest: digest(binding), csrfDigest: digest(xsrf) };
      const result = await execute(SET_PX_WITH_TIME_NX_LUA, handle, JSON.stringify(value), String(ttl * 1000));
      if (result !== "OK") throw new OidcStateUnavailableError();
      return { handle, xsrf };
    },
    async read(handle: string, binding: string, xsrf: string) {
      if (
        !OidcReturnHandleSchema.safeParse(handle).success ||
        !OidcReturnHandleSchema.safeParse(binding).success ||
        !OidcReturnHandleSchema.safeParse(xsrf).success
      ) {
        return null;
      }
      const raw = await execute(GET_WITH_TIME_LUA, handle);
      try {
        const timedValue = parseRedisValueWithTime(raw);
        if (timedValue === null) return null;
        const [text, now] = timedValue;
        const value = logoutRecordSchema.parse(JSON.parse(text));
        if (value.browserDigest !== digest(binding) || value.csrfDigest !== digest(xsrf) || value.expiresAt <= now) {
          return null;
        }
        return { value, raw: text };
      } catch {
        throw new OidcStateUnavailableError("corrupt");
      }
    },
    async consume(handle: string, raw: string) {
      const result = await execute(CAS_DEL_EXACT_LUA, handle, raw);
      if (result !== 0 && result !== 1) throw new OidcStateUnavailableError();
      return result === 1;
    },
  };
}
