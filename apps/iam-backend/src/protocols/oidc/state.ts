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
import { z } from "zod";
import { OidcStateUnavailableError } from "./errors";
import { OidcResponseModeSchema, OidcReturnHandleSchema } from "./wire";

export interface OidcStateRedis {
  eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown>;
}
export const randomHandle = () => randomBytes(32).toString("base64url");
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const completionDigestSchema = z.string().regex(/^(?:[a-f0-9]{64}|qr:[a-f0-9]{64}:(?:[a-f0-9]{64})?)$/u);
export const acceptedAuthorizationSchema = z
  .object({
    issuer: z.url(),
    clientId: z.string().min(1),
    redirectUri: z.url(),
    scope: z.string().min(1),
    state: z.string().min(1).optional(),
    responseMode: OidcResponseModeSchema,
    codeChallenge: z.string().regex(PKCE_VALUE_PATTERN).optional(),
    codeChallengeMethod: z.literal("S256").optional(),
    nonce: z.string().optional(),
    prompt: z.string(),
    maxAge: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    ({ codeChallenge, codeChallengeMethod }) => (codeChallenge === undefined) === (codeChallengeMethod === undefined),
    "PKCE challenge and method must be provided together",
  );
export type AcceptedAuthorization = z.infer<typeof acceptedAuthorizationSchema>;
export const codeRecordSchema = acceptedAuthorizationSchema.safeExtend({
  version: z.literal(1),
  protocol: z.literal("oidc"),
  codeId: OidcReturnHandleSchema,
  userSessionId: z.uuid(),
  clientSessionId: z.uuid(),
  userSessionInstance: z.uuid(),
  clientSessionInstance: z.uuid(),
  issuedAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().positive(),
});
export type OidcCodeRecord = z.infer<typeof codeRecordSchema>;
const codeTombstoneSchema = z
  .object({
    version: z.literal(1),
    issuer: z.url().optional(),
    tokenDigest: digestSchema,
    refreshFamilyId: z.uuid().optional(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
const takeCodeResultSchema = z.tuple([
  z.enum(["code", "replayed", "missing"]),
  z.string(),
  z.number().int().nonnegative(),
]);

export const continuationSchema = z
  .object({
    version: z.literal(1),
    authorization: acceptedAuthorizationSchema,
    browserDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    completionDigest: completionDigestSchema.nullable(),
    reauthFrom: z
      .object({
        userSessionId: z.uuid(),
        instance: z.uuid(),
        authTime: z.number().int().nonnegative(),
      })
      .strict()
      .optional(),
    expiresAt: z.number().int().positive(),
  })
  .strict();
export type OidcContinuation = z.infer<typeof continuationSchema>;

export function statePrefix(namespace: string) {
  return `${z
    .string()
    .regex(/^[\w:-]+$/u)
    .parse(namespace)}:oidc:v1:`;
}
export function parseOidcCode(code: string) {
  if (code.length > 200) return null;
  const [codeId, userSessionId, clientSessionId, extra] = code.split(".");
  if (
    extra !== undefined ||
    !OidcReturnHandleSchema.safeParse(codeId).success ||
    !z.uuid().safeParse(userSessionId).success ||
    !z.uuid().safeParse(clientSessionId).success
  ) {
    return null;
  }
  return { codeId: codeId!, userSessionId: userSessionId!, clientSessionId: clientSessionId! };
}
export function codeDigest(clientId: string, code: NonNullable<ReturnType<typeof parseOidcCode>>) {
  return digest(JSON.stringify([clientId, code.userSessionId, code.clientSessionId, code.codeId]));
}

/** The protocol alone owns these records. Every Code key includes the original Client and both session IDs. */
export function createOidcState(redis: OidcStateRedis, namespace: string) {
  const prefix = statePrefix(namespace);
  async function execute(script: string, keys: string[], ...args: string[]) {
    try {
      return await redis.eval(script, keys.length, ...keys, ...args);
    } catch {
      throw new OidcStateUnavailableError();
    }
  }
  async function readContinuation(handle: string, browserBinding: string) {
    if (!OidcReturnHandleSchema.safeParse(handle).success || !browserBinding) return null;
    const raw = await execute(GET_WITH_TIME_LUA, [`${prefix}continuation:${digest(handle)}`]);
    try {
      const timedValue = parseRedisValueWithTime(raw);
      if (timedValue === null) return null;
      const [text, now] = timedValue;
      const value = continuationSchema.parse(JSON.parse(text));
      if (value.expiresAt <= now || value.browserDigest !== digest(browserBinding)) return null;
      return value;
    } catch {
      throw new OidcStateUnavailableError("corrupt");
    }
  }
  return {
    async takeCode(clientId: string, identity: NonNullable<ReturnType<typeof parseOidcCode>>) {
      const keyDigest = codeDigest(clientId, identity);
      const result = await execute(TAKE_CODE_LUA, [`${prefix}code:${keyDigest}`, `${prefix}code-used:${keyDigest}`]);
      try {
        const [kind, raw, now] = takeCodeResultSchema.parse(result);
        if (kind === "code") return { kind, raw, now } as const;
        if (kind === "replayed") {
          const tombstone = codeTombstoneSchema.parse(JSON.parse(raw));
          if (tombstone.expiresAt > now) {
            const { issuer, tokenDigest, refreshFamilyId } = tombstone;
            return {
              kind,
              tokenDigest,
              ...(issuer === undefined ? {} : { issuer }),
              ...(refreshFamilyId === undefined ? {} : { refreshFamilyId }),
            } as const;
          }
        }
        return { kind: "missing" } as const;
      } catch {
        throw new OidcStateUnavailableError("corrupt");
      }
    },
    async saveCodeTombstone(code: OidcCodeRecord, tokenDigest: string, refreshFamilyId?: string) {
      const value = codeTombstoneSchema.parse({
        version: 1,
        issuer: code.issuer,
        tokenDigest,
        refreshFamilyId,
        expiresAt: code.expiresAt,
      });
      const result = await execute(
        SAVE_CODE_TOMBSTONE_LUA,
        [`${prefix}code-used:${codeDigest(code.clientId, code)}`],
        JSON.stringify(value),
        String(value.expiresAt),
      );
      if (result !== "OK" && result !== "expired") throw new OidcStateUnavailableError();
    },
    async saveCode(record: OidcCodeRecord) {
      const value = codeRecordSchema.parse(record);
      const result = await execute(
        SET_PXAT_NX_LUA,
        [`${prefix}code:${codeDigest(value.clientId, value)}`],
        JSON.stringify(value),
        String(value.expiresAt),
      );
      if (result !== "OK") throw new OidcStateUnavailableError();
    },
    async readCode(clientId: string, code: string) {
      const identity = parseOidcCode(code);
      if (!identity) return null;
      const raw = await execute("return redis.call('GET',KEYS[1])", [
        `${prefix}code:${codeDigest(clientId, identity)}`,
      ]);
      if (raw === null) return null;
      try {
        const value = codeRecordSchema.parse(JSON.parse(String(raw)));
        if (value.clientId !== clientId || codeDigest(value.clientId, value) !== codeDigest(clientId, identity))
          throw new Error("Code identity mismatch");
        return value;
      } catch {
        throw new OidcStateUnavailableError("corrupt");
      }
    },
    async saveContinuation(
      input: Omit<OidcContinuation, "version" | "expiresAt" | "browserDigest">,
      browserBinding: string,
      ttl: number,
    ) {
      const handle = randomHandle();
      const value = { ...input, version: 1, browserDigest: digest(browserBinding) };
      const result = await execute(
        SET_PX_WITH_TIME_NX_LUA,
        [`${prefix}continuation:${digest(handle)}`],
        JSON.stringify(value),
        String(ttl * 1000),
      );
      if (result !== "OK") throw new OidcStateUnavailableError();
      return handle;
    },
    readContinuation,
    async updateCompletion(
      handle: string,
      browserBinding: string,
      issuer: string,
      proof: { kind: "guard"; digest: string } | { kind: "qr"; digest: string } | { kind: "existing" },
    ) {
      if (!OidcReturnHandleSchema.safeParse(handle).success || !browserBinding) return false;
      const result = await execute(
        `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, v = pcall(cjson.decode, raw)
if not ok or type(v) ~= 'table' or type(v.authorization) ~= 'table' or type(v.expiresAt) ~= 'number' then
  return -1
end
local t = redis.call('TIME')
if v.browserDigest ~= ARGV[1] or v.authorization.issuer ~= ARGV[2]
   or v.expiresAt <= t[1]*1000 + math.floor(t[2]/1000) then
  return 0
end
local root, guard = '', ''
local current = v.completionDigest
if type(current) == 'string' then
  if string.sub(current, 1, 3) == 'qr:' then
    root, guard = string.match(current, '^qr:([a-f0-9]+):([a-f0-9]*)$')
    if not root or #root ~= 64 or (#guard ~= 0 and #guard ~= 64) then return -1 end
  else
    if #current ~= 64 or not string.match(current, '^[a-f0-9]+$') then return -1 end
    guard = current
  end
elseif current ~= cjson.null then
  return -1
end
if ARGV[3] == 'qr' then
  root = ARGV[4]
elseif ARGV[3] == 'guard' then
  guard = ARGV[4]
elseif not v.reauthFrom then
  -- Existing-root QR recovery retires an ordinary guard proof and preserves exact QR recovery.
  guard = ''
end
if root ~= '' then
  v.completionDigest = 'qr:' .. root .. ':' .. guard
elseif guard ~= '' then
  v.completionDigest = guard
else
  v.completionDigest = cjson.null
end
local maxAge = v.authorization.maxAge
local value
if type(maxAge) == 'number' and maxAge >= 1e14 then
  -- cjson rounds large safe integers when it encodes them.
  local sentinel = '__IAM_MAX_AGE__'
  while string.find(raw, sentinel, 1, true) do sentinel = sentinel .. 'X' end
  v.authorization.maxAge = sentinel
  local encoded = cjson.encode(v)
  local first, last = string.find(encoded, '"' .. sentinel .. '"', 1, true)
  value = string.sub(encoded, 1, first - 1) .. string.format('%.0f', maxAge) .. string.sub(encoded, last + 1)
else
  value = cjson.encode(v)
end
redis.call('SET', KEYS[1], value, 'KEEPTTL')
return 1
`,
        [`${prefix}continuation:${digest(handle)}`],
        digest(browserBinding),
        issuer,
        proof.kind,
        "digest" in proof ? proof.digest : "",
      );
      if (result !== 0 && result !== 1) throw new OidcStateUnavailableError("corrupt");
      return result === 1;
    },
    async consumeContinuation(handle: string, browserBinding: string) {
      const result = await execute(
        CAS_DEL_WITH_TIME_LUA,
        [`${prefix}continuation:${digest(handle)}`],
        digest(browserBinding),
      );
      if (result !== 0 && result !== 1) throw new OidcStateUnavailableError("corrupt");
      return result === 1;
    },
  };
}
