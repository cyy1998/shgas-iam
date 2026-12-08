import { createHash, randomBytes } from "node:crypto";
import { PKCE_VALUE_PATTERN } from "@backend/platform/runtime/pkce";
import {
  CAS_DEL_WITH_TIME_LUA,
  GET_WITH_TIME_LUA,
  parseRedisValueWithTime,
  SAVE_CODE_TOMBSTONE_LUA,
  SET_PX_WITH_TIME_NX_LUA,
  SET_PXAT_NX_LUA,
  TAKE_CODE_LUA,
} from "@backend/platform/runtime/redis/atomic-state-scripts";
import { ContinuationHandleSchema } from "@iam/contracts-auth";
import { z } from "zod";
import { type CustomSsoStateRedis, CustomSsoStateUnavailableError, createCustomSsoStateRedis } from "./state-redis";

const acceptedSchema = z
  .object({
    clientCode: z.string().min(1),
    redirectUrl: z.url(),
    callbackEndpoint: z.url(),
    state: z.string().optional(),
    codeChallenge: z.string().regex(PKCE_VALUE_PATTERN).optional(),
    codeChallengeMethod: z.literal("S256").optional(),
    prompt: z.enum(["none", "login"]).optional(),
    maxAge: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    ({ codeChallenge, codeChallengeMethod }) => (codeChallenge === undefined) === (codeChallengeMethod === undefined),
  );
export type AcceptedAuthorization = z.infer<typeof acceptedSchema>;
export const codeRecordSchema = acceptedSchema.safeExtend({
  version: z.literal(1),
  protocol: z.literal("custom_sso"),
  codeId: ContinuationHandleSchema,
  userSessionId: z.uuid(),
  clientSessionId: z.uuid(),
  userSessionInstance: z.uuid(),
  clientSessionInstance: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type CustomSsoCodeRecord = z.infer<typeof codeRecordSchema>;
const codeTombstoneSchema = z
  .object({
    version: z.literal(1),
    tokenDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    expiresAt: z.number().int().positive(),
  })
  .strict();
const takeCodeResultSchema = z.tuple([
  z.enum(["code", "replayed", "missing"]),
  z.string(),
  z.number().int().nonnegative(),
]);
const pendingAuthorizationSchema = acceptedSchema.safeExtend({
  reauthFrom: z
    .object({ userSessionId: z.uuid(), instance: z.uuid(), authTime: z.number().int().nonnegative() })
    .strict()
    .optional(),
});
type PendingAuthorization = z.infer<typeof pendingAuthorizationSchema>;
export type ReauthFrom = NonNullable<PendingAuthorization["reauthFrom"]>;
export const continuationSchema = pendingAuthorizationSchema.safeExtend({
  browserDigest: z.string().regex(/^[a-f0-9]{64}$/u),
  expiresAt: z.number().int().positive(),
});

// Redis cjson rounds large safe integers. Append the expiry to the serialized object to preserve maxAge.
const SET_CONTINUATION_WITH_MAX_AGE_LUA = `
local t = redis.call('TIME')
local expiresAt = t[1]*1000 + math.floor(t[2]/1000) + tonumber(ARGV[2])
local value = string.sub(ARGV[1], 1, -2) .. string.format(',"expiresAt":%.0f}', expiresAt)
return redis.call('SET', KEYS[1], value, 'PX', ARGV[2], 'NX')
`;
export const randomHandle = () => randomBytes(32).toString("base64url");
const digest = (value: string) => createHash("sha256").update(value).digest("hex");

const codeLocatorSchema = z.tuple([ContinuationHandleSchema, z.uuid(), z.uuid()]);

export function parseAuthorizationCode(code: string) {
  if (code.length > 200) return null;
  const parsed = codeLocatorSchema.safeParse(code.split("."));
  if (!parsed.success) return null;
  const [codeId, userSessionId, clientSessionId] = parsed.data;
  return { codeId, userSessionId, clientSessionId };
}

type CodeLocator = NonNullable<ReturnType<typeof parseAuthorizationCode>>;

export function codeDigest(clientCode: string, { codeId, userSessionId, clientSessionId }: CodeLocator) {
  return digest(JSON.stringify([clientCode, userSessionId, clientSessionId, codeId]));
}

/** The protocol owns these records. Each Code key includes its Client and both session IDs. */
export function createCustomSsoState(redis: CustomSsoStateRedis, namespace: string) {
  const { prefix, execute } = createCustomSsoStateRedis(redis, namespace);
  const codeKey = (clientCode: string, locator: CodeLocator) => `${prefix}code:${codeDigest(clientCode, locator)}`;
  const continuationKey = (handle: string) => `${prefix}continuation:${digest(handle)}`;
  return {
    async takeCode(clientCode: string, locator: CodeLocator) {
      const keyDigest = codeDigest(clientCode, locator);
      const result = await execute(TAKE_CODE_LUA, [`${prefix}code:${keyDigest}`, `${prefix}code-used:${keyDigest}`]);
      try {
        const [kind, raw, now] = takeCodeResultSchema.parse(result);
        if (kind === "code") return { kind, raw, now } as const;
        if (kind === "replayed") {
          const tombstone = codeTombstoneSchema.parse(JSON.parse(raw));
          if (tombstone.expiresAt > now) return { kind, tokenDigest: tombstone.tokenDigest } as const;
        }
        return { kind: "missing" } as const;
      } catch {
        throw new CustomSsoStateUnavailableError("corrupt");
      }
    },
    async saveCodeTombstone(record: CustomSsoCodeRecord, tokenDigest: string) {
      const value = codeTombstoneSchema.parse({ version: 1, tokenDigest, expiresAt: record.expiresAt });
      const result = await execute(
        SAVE_CODE_TOMBSTONE_LUA,
        `${prefix}code-used:${codeDigest(record.clientCode, record)}`,
        JSON.stringify(value),
        String(value.expiresAt),
      );
      if (result !== "OK" && result !== "expired") throw new CustomSsoStateUnavailableError();
    },
    async saveCode(record: CustomSsoCodeRecord) {
      const value = codeRecordSchema.parse(record);
      const result = await execute(
        SET_PXAT_NX_LUA,
        codeKey(value.clientCode, value),
        JSON.stringify(value),
        String(value.expiresAt),
      );
      if (result !== "OK") throw new CustomSsoStateUnavailableError();
    },
    async readCode(clientCode: string, code: string) {
      const locator = parseAuthorizationCode(code);
      if (!locator) return null;
      const { codeId, userSessionId, clientSessionId } = locator;
      const raw = await execute("return redis.call('GET', KEYS[1])", codeKey(clientCode, locator));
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
    async saveContinuation(pending: PendingAuthorization, browserBinding: string, ttlSeconds: number) {
      const handle = randomHandle();
      const value = pendingAuthorizationSchema.parse(pending);
      const result = await execute(
        value.maxAge === undefined ? SET_PX_WITH_TIME_NX_LUA : SET_CONTINUATION_WITH_MAX_AGE_LUA,
        continuationKey(handle),
        JSON.stringify({ ...value, browserDigest: digest(browserBinding) }),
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
      const result = await execute(CAS_DEL_WITH_TIME_LUA, continuationKey(handle), digest(browserBinding));
      if (result !== 0 && result !== 1) throw new CustomSsoStateUnavailableError("corrupt");
      return result === 1;
    },
  };
}
