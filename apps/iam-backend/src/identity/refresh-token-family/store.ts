import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";
import { z } from "zod";

export interface RefreshTokenRedis {
  eval(script: string, keyCount: number, ...args: string[]): Promise<unknown>;
}

export class RefreshTokenStateUnavailableError extends Error {
  constructor(readonly outcome: "unknown" | "corrupt") {
    super(`Refresh Token state is ${outcome}`);
    this.name = "RefreshTokenStateUnavailableError";
  }
}

// Redis Lua cjson preserves up to 14 significant digits.
const positiveInteger = z.int().min(1).max(99_999_999_999_999);
const digestSchema = z.string().regex(/^[a-f0-9]{64}$/u);
const identity = z.string().min(1);
const metadata = z.record(z.string(), z.string());
const MAX_PREVIOUS_ACCESS_TOKENS = 64;
const familyIdentity = z.object({
  familyId: identity,
  clientId: identity,
  userSessionId: identity,
  clientSessionId: identity,
  userSessionInstance: identity,
  clientSessionInstance: identity,
});
const familySchema = familyIdentity
  .extend({
    version: z.literal(1),
    status: z.enum(["active", "revoked"]),
    currentGeneration: positiveInteger,
    currentDigest: digestSchema,
    currentAccessDigest: digestSchema,
    previousDigest: digestSchema.optional(),
    graceUntil: positiveInteger.optional(),
    graceFingerprint: identity.optional(),
    metadata,
    createdAt: positiveInteger,
    expiresAt: positiveInteger,
    replayRetentionExpiresAt: positiveInteger,
  })
  .strict();
export type RefreshTokenFamilyRecord = z.infer<typeof familySchema>;

const tokenSchema = z
  .object({
    version: z.literal(1),
    familyId: identity,
    generation: positiveInteger,
    status: z.enum(["active", "used"]),
    clientId: identity,
    digest: digestSchema,
    issuedAt: positiveInteger,
    usedAt: positiveInteger.optional(),
    expiresAt: positiveInteger,
  })
  .strict();
export type RefreshTokenRecord = z.infer<typeof tokenSchema>;

const missing = z.object({ kind: z.literal("missing") });
const expired = z.object({ kind: z.literal("expired") });
const mismatch = z.object({ kind: z.literal("mismatch") });
const familyRevoked = z.object({ kind: z.literal("family_revoked"), familyId: identity });
const atGeneration = z.object({ familyId: identity, generation: positiveInteger });
const deadline = atGeneration.extend({ now: positiveInteger, expiresAt: positiveInteger });
const inspected = z.object({ family: familySchema, token: tokenSchema, now: positiveInteger });
const revocation = z.object({
  familyId: identity,
  revokedCurrentRefresh: z.boolean(),
  revokedCurrentAccess: z.boolean(),
});

const issueResult = z.discriminatedUnion("kind", [
  deadline.extend({ kind: z.literal("issued"), generation: z.literal(1) }),
  expired,
  z.object({ kind: z.literal("collision") }),
]);
const inspectResult = z.discriminatedUnion("kind", [
  missing,
  expired,
  mismatch,
  z.object({ kind: z.literal("family_revoked"), family: familySchema }),
  inspected.extend({ kind: z.literal("active") }),
  inspected.extend({ kind: z.literal("grace_eligible") }),
  inspected.extend({ kind: z.literal("replayed") }),
]);
const rotateResult = z.discriminatedUnion("kind", [
  missing,
  expired,
  mismatch,
  familyRevoked,
  z.object({ kind: z.literal("grace_conflict"), familyId: identity }),
  atGeneration.extend({ kind: z.literal("grace_hit"), sealed: z.string() }),
  revocation.extend({ kind: z.literal("replayed") }),
  deadline.extend({ kind: z.literal("rotated") }),
  z.object({ kind: z.literal("collision") }),
]);
const revokeResult = z.discriminatedUnion("kind", [
  missing,
  expired,
  familyRevoked,
  revocation.extend({ kind: z.literal("revoked") }),
]);
const replayResult = z.discriminatedUnion("kind", [
  ...revokeResult.options,
  mismatch,
  z.object({ kind: z.literal("active") }),
  z.object({ kind: z.literal("grace_eligible") }),
]);
const compensateResult = z.discriminatedUnion("kind", [
  ...revokeResult.options,
  mismatch,
  z.object({ kind: z.literal("removed"), familyId: identity }),
]);

const issueInput = familyIdentity.extend({
  refreshToken: z.string(),
  currentAccessDigest: digestSchema,
  currentAccessExpiresAt: positiveInteger.optional(),
  metadata,
  expiresAt: positiveInteger,
  replayRetentionExpiresAt: positiveInteger.optional(),
});
const rotationInput = familyIdentity
  .pick({
    familyId: true,
    clientId: true,
    userSessionInstance: true,
    clientSessionInstance: true,
  })
  .extend({
    oldRefreshToken: z.string(),
    newRefreshToken: z.string(),
    newAccessTokenDigest: digestSchema,
    // The caller supplies serialized access state without bearer plaintext.
    newAccessTokenValue: z.string().min(1),
    newAccessExpiresAt: positiveInteger,
    newRefreshExpiresAt: positiveInteger,
    maxGraceExpiresAt: positiveInteger.optional(),
    graceFingerprint: identity,
    nextMetadata: metadata,
  });

// All decisions about expiry, grace and replay share the same clock and execution.
const FAMILY_SCRIPT = `
local prefix, accessPrefix, request = ARGV[1], ARGV[2], cjson.decode(ARGV[3])
local clock = redis.call('TIME')
local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
local function key(kind, id) return prefix .. kind .. ':' .. id end
local function accessKey(id) return accessPrefix .. id end
local function reply(kind, value)
  value = value or {}
  value.kind = kind
  return cjson.encode(value)
end
local function read(k)
  local raw = redis.pcall('GET', k)
  if not raw then return nil end
  if type(raw) ~= 'string' then return false end
  local ok, value = pcall(cjson.decode, raw)
  if not ok or type(value) ~= 'table' then return false end
  return value
end
local function integer(n)
  return type(n) == 'number' and n >= 1 and n <= 99999999999999 and n == math.floor(n)
end
local function text(s) return type(s) == 'string' and #s > 0 end
local function digest(s) return type(s) == 'string' and #s == 64 and not string.find(s, '[^a-f0-9]') end
local function readFamily(id)
  local family = read(key('rfam', id))
  if not family then return family end
  if family.version ~= 1 or family.familyId ~= id or (family.status ~= 'active' and family.status ~= 'revoked')
    or not text(family.clientId) or not text(family.userSessionId) or not text(family.clientSessionId)
    or not text(family.userSessionInstance) or not text(family.clientSessionInstance)
    or not integer(family.currentGeneration) or not digest(family.currentDigest) or not digest(family.currentAccessDigest)
    or not integer(family.createdAt) or not integer(family.expiresAt) or family.createdAt >= family.expiresAt
    or not integer(family.replayRetentionExpiresAt) or family.replayRetentionExpiresAt < family.expiresAt
    or type(family.metadata) ~= 'table' or (family.currentGeneration > 1) ~= digest(family.previousDigest)
    or (family.previousDigest ~= nil and not digest(family.previousDigest))
    or (family.graceUntil ~= nil and (not family.previousDigest or not integer(family.graceUntil)
      or family.graceUntil > family.expiresAt or not text(family.graceFingerprint)))
    or (family.graceUntil == nil and family.graceFingerprint ~= nil) then return false end
  for name, value in pairs(family.metadata) do
    if type(name) ~= 'string' or type(value) ~= 'string' then return false end
  end
  return family
end
local function readAccessHistory(id)
  local history = read(key('rfam_at', id))
  if not history then return history end
  if history.version ~= 1
    or (history.currentAccessDigest ~= nil and not digest(history.currentAccessDigest))
    or (history.currentAccessExpiresAt ~= nil and not integer(history.currentAccessExpiresAt))
    or ((history.currentAccessDigest ~= nil) ~= (history.currentAccessExpiresAt ~= nil)) then
    return false
  end
  local active = history.active
  if active ~= nil then
    if type(active) ~= 'table' or #active == 0 or #active > ${MAX_PREVIOUS_ACCESS_TOKENS} then return false end
    for index, entry in pairs(active) do
      if not integer(index) or index > #active or type(entry) ~= 'table'
        or not digest(entry.digest) or not integer(entry.expiresAt) then return false end
    end
  end
  return history
end
local function readToken(id)
  local token = read(key('rt', id))
  if not token then return token end
  if token.version ~= 1 or token.digest ~= id or not text(token.familyId) or not text(token.clientId)
    or not integer(token.generation) or not integer(token.issuedAt) or not integer(token.expiresAt)
    or token.issuedAt >= token.expiresAt then return false end
  if token.status == 'used' and integer(token.usedAt) and token.usedAt >= token.issuedAt
    and token.usedAt < token.expiresAt then return token end
  if token.status == 'active' and token.usedAt == nil then return token end
  return false
end
local function write(k, value, expiresAt)
  redis.call('SET', k, cjson.encode(value), 'PXAT', expiresAt)
end
local function writeFamily(family)
  write(key('rfam', family.familyId), family, family.replayRetentionExpiresAt)
end
local function writeToken(family, issuedAt)
  write(key('rt', family.currentDigest), {
    version=1, familyId=family.familyId, generation=family.currentGeneration, status='active',
    clientId=family.clientId, digest=family.currentDigest, issuedAt=issuedAt, expiresAt=family.expiresAt,
  }, family.expiresAt)
end
local function deleteGrace(family)
  if family.previousDigest then redis.call('DEL', key('rgrace', family.previousDigest)) end
end
local function clearAccessHistory(family)
  local history = readAccessHistory(family.familyId)
  if history == false then
    redis.call('DEL', key('rfam_at', family.familyId))
    return false
  end
  if history then
    if history.currentAccessDigest and history.currentAccessDigest ~= family.currentAccessDigest then
      redis.call('DEL', accessKey(history.currentAccessDigest))
    end
    for _, entry in ipairs(history.active or {}) do
      redis.call('DEL', accessKey(entry.digest))
    end
    redis.call('DEL', key('rfam_at', family.familyId))
  end
  return true
end
local function revoke(family, kind)
  family.status = 'revoked'
  local refresh = redis.call('DEL', key('rt', family.currentDigest))
  local access = redis.call('DEL', accessKey(family.currentAccessDigest))
  local historyCleared = clearAccessHistory(family)
  deleteGrace(family)
  writeFamily(family)
  if not historyCleared then return reply('corrupt') end
  return reply(kind, {familyId=family.familyId, revokedCurrentRefresh=refresh == 1, revokedCurrentAccess=access == 1})
end
local function unavailable(record, deadline)
  if record == false then return 'corrupt' end
  if not record then return 'missing' end
  if deadline <= now then return 'expired' end
end
local function generation(family)
  return {familyId=family.familyId, generation=family.currentGeneration, now=now, expiresAt=family.expiresAt}
end
local function isCurrent(token, family)
  return token.status == 'active' and token.generation == family.currentGeneration and token.digest == family.currentDigest
end
local function grace(token, family)
  if token.status == 'used' and token.generation == family.currentGeneration - 1
    and token.digest == family.previousDigest and request.graceWindowMs > 0 and family.graceUntil
    and now < family.graceUntil then
    return redis.pcall('GET', key('rgrace', token.digest))
  end
end

if request.action == 'issue' then
  local family = request.family
  if family.expiresAt <= now then return reply('expired') end
  if family.replayRetentionExpiresAt < family.expiresAt then return reply('corrupt') end
  if request.currentAccessExpiresAt ~= nil and not integer(request.currentAccessExpiresAt) then
    return reply('corrupt')
  end
  if redis.call('EXISTS', key('rfam', family.familyId), key('rt', family.currentDigest), key('rfam_at', family.familyId)) > 0 then
    return reply('collision')
  end
  family.createdAt = now
  writeFamily(family)
  writeToken(family, now)
  if request.currentAccessExpiresAt ~= nil then
    write(key('rfam_at', family.familyId), {
      version=1,
      currentAccessDigest=family.currentAccessDigest,
      currentAccessExpiresAt=request.currentAccessExpiresAt,
    }, family.replayRetentionExpiresAt)
  end
  return reply('issued', generation(family))
end

if request.action == 'revoke' or request.action == 'compensate' then
  local family = readFamily(request.familyId)
  local failure = unavailable(family, family and family.replayRetentionExpiresAt)
  if failure then return reply(failure) end
  if family.status == 'revoked' then
    if not clearAccessHistory(family) then return reply('corrupt') end
    return reply('family_revoked', {familyId=family.familyId})
  end
  if request.action == 'compensate' and family.currentGeneration == 1 then
    if family.currentDigest ~= request.digest then return reply('mismatch') end
    redis.call('DEL', key('rfam', family.familyId), key('rt', request.digest), key('rfam_at', family.familyId))
    return reply('removed', {familyId=family.familyId})
  end
  return revoke(family, 'revoked')
end

local token = readToken(request.digest)
local failure = unavailable(token, token and token.expiresAt)
if failure then return reply(failure) end
if token.clientId ~= request.clientId or (request.familyId and token.familyId ~= request.familyId) then
  return reply('mismatch')
end
local family = readFamily(token.familyId)
local familyDeadline = family and (token.status == 'active' and family.expiresAt or family.replayRetentionExpiresAt)
failure = unavailable(family, familyDeadline)
if failure then return reply(failure) end
if family.clientId ~= token.clientId then return reply('corrupt') end
if request.action == 'rotate' and (family.userSessionInstance ~= request.userSessionInstance
  or family.clientSessionInstance ~= request.clientSessionInstance) then return reply('mismatch') end
if family.status == 'revoked' then
  if request.action == 'inspect' then return reply('family_revoked', {family=family}) end
  if not clearAccessHistory(family) then return reply('corrupt') end
  return reply('family_revoked', {familyId=family.familyId})
end

local current = isCurrent(token, family)
local sealed = grace(token, family)
if type(sealed) == 'table' then return reply('corrupt') end
if request.action == 'inspect' then
  local kind = current and 'active' or (sealed and 'grace_eligible' or 'replayed')
  return reply(kind, {family=family, token=token, now=now})
end
if request.action == 'replay' then
  if current then return reply('active') end
  if sealed then return reply('grace_eligible') end
  return revoke(family, 'revoked')
end

if sealed then
  if family.graceFingerprint ~= request.graceFingerprint then return reply('grace_conflict', {familyId=family.familyId}) end
  return reply('grace_hit', {familyId=family.familyId, generation=family.currentGeneration, sealed=sealed})
end
if not current then return revoke(family, 'replayed') end
local graceCap = request.maxGraceExpiresAt or request.newAccessExpiresAt
if request.newAccessExpiresAt <= now or request.newRefreshExpiresAt <= now or graceCap <= now then
  return reply('expired')
end
if not integer(family.currentGeneration + 1) then return reply('corrupt') end
local history = readAccessHistory(family.familyId)
if history == false then return reply('corrupt') end
if redis.call('EXISTS', key('rt', request.newDigest), accessKey(request.newAccessTokenDigest)) > 0 then
  return reply('collision')
end

deleteGrace(family)
local retentionExp = math.max(family.replayRetentionExpiresAt, request.newRefreshExpiresAt)
token.status, token.usedAt, token.expiresAt = 'used', now, retentionExp
family.currentGeneration = family.currentGeneration + 1
family.previousDigest, family.currentDigest = token.digest, request.newDigest
local active = {}
local seen = {}
local function trackAccess(digestValue, expiresAt)
  if expiresAt > now and not seen[digestValue] then
    seen[digestValue] = true
    table.insert(active, {digest=digestValue, expiresAt=expiresAt})
  end
end
if history and history.active then
  for _, entry in ipairs(history.active) do
    trackAccess(entry.digest, entry.expiresAt)
  end
end
if history and history.currentAccessDigest and history.currentAccessDigest ~= family.currentAccessDigest then
  trackAccess(history.currentAccessDigest, history.currentAccessExpiresAt)
end
local previousAccessExpiresAt = (history and history.currentAccessDigest == family.currentAccessDigest and history.currentAccessExpiresAt)
  or family.expiresAt
trackAccess(family.currentAccessDigest, previousAccessExpiresAt)
while #active > ${MAX_PREVIOUS_ACCESS_TOKENS} do table.remove(active, 1) end
local nextHistory = {
  version=1,
  currentAccessDigest=request.newAccessTokenDigest,
  currentAccessExpiresAt=request.newAccessExpiresAt,
}
if #active > 0 then nextHistory.active = active end
family.currentAccessDigest = request.newAccessTokenDigest
family.metadata, family.expiresAt = request.nextMetadata, request.newRefreshExpiresAt
family.replayRetentionExpiresAt = retentionExp
family.graceUntil, family.graceFingerprint = nil, nil
if request.graceWindowMs > 0 then
  local graceUntil = math.min(family.expiresAt, request.newAccessExpiresAt, graceCap, now + request.graceWindowMs)
  if graceUntil > now then
    family.graceUntil = graceUntil
    family.graceFingerprint = request.graceFingerprint
    redis.call('SET', key('rgrace', token.digest), request.sealedGrace, 'PXAT', graceUntil)
  end
end
write(key('rt', token.digest), token, retentionExp)
writeToken(family, now)
redis.call('SET', accessKey(family.currentAccessDigest), request.newAccessTokenValue, 'PXAT', request.newAccessExpiresAt)
write(key('rfam_at', family.familyId), nextHistory, retentionExp)
writeFamily(family)
return reply('rotated', generation(family))
`;

interface GraceBinding {
  clientId: string;
  familyId: string;
  oldRefreshToken: string;
  oldDigest: string;
  graceFingerprint: string;
}

function graceCipherParameters(prefix: string, binding: GraceBinding) {
  const { clientId, familyId, oldRefreshToken, oldDigest, graceFingerprint } = binding;
  return {
    key: Buffer.from(hkdfSync("sha256", oldRefreshToken, familyId, "iam:rt:grace:v1", 32)),
    aad: Buffer.from(JSON.stringify([prefix, clientId, familyId, oldDigest, graceFingerprint])),
  };
}

function sealGrace(prefix: string, binding: GraceBinding, payload: unknown) {
  const { key, aad } = graceCipherParameters(prefix, binding);
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(payload), "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

function unsealGrace(prefix: string, binding: GraceBinding, sealed: string): unknown {
  const { key, aad } = graceCipherParameters(prefix, binding);
  const envelope = Buffer.from(sealed, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, envelope.subarray(0, 12), { authTagLength: 16 });
  decipher.setAAD(aad);
  decipher.setAuthTag(envelope.subarray(12, 28));
  const clear = Buffer.concat([decipher.update(envelope.subarray(28)), decipher.final()]);
  return JSON.parse(clear.toString("utf8"));
}

function digest(bearer: string): string {
  return createHash("sha256").update(bearer).digest("hex");
}

const keyPrefixSchema = z.string().regex(/^[\w:-]+:$/u);

export function createRefreshTokenStore<TGracePayload>(options: {
  redis: RefreshTokenRedis;
  prefix: string;
  accessTokenKeyPrefix: string;
  bearerPrefix: string;
  graceWindowMs: number;
  gracePayloadSchema: z.ZodType<TGracePayload>;
}) {
  const { redis, gracePayloadSchema } = options;
  const prefix = keyPrefixSchema.parse(options.prefix);
  const accessTokenKeyPrefix = keyPrefixSchema.parse(options.accessTokenKeyPrefix);
  const bearerPrefix = z
    .string()
    .regex(/^[a-z]{2,8}_$/u)
    .parse(options.bearerPrefix);
  const graceWindowMs = z.int().min(0).max(60_000).parse(options.graceWindowMs);
  const bearerPattern = new RegExp(`^${bearerPrefix}[A-Za-z0-9_-]{43}$`, "u");

  function isValidBearerFormat(bearer: string): boolean {
    return bearer.length === bearerPrefix.length + 43 && bearerPattern.test(bearer);
  }

  async function execute<T>(request: object, resultSchema: z.ZodType<T>): Promise<T> {
    let raw: unknown;
    try {
      raw = await redis.eval(FAMILY_SCRIPT, 0, prefix, accessTokenKeyPrefix, JSON.stringify(request));
    } catch {
      throw new RefreshTokenStateUnavailableError("unknown");
    }
    if (typeof raw !== "string") throw new RefreshTokenStateUnavailableError("corrupt");
    try {
      return resultSchema.parse(JSON.parse(raw));
    } catch {
      throw new RefreshTokenStateUnavailableError("corrupt");
    }
  }

  return {
    generateBearer: () => `${bearerPrefix}${randomBytes(32).toString("base64url")}`,
    digest,
    isValidBearerFormat,
    async issueFamily(input: z.input<typeof issueInput>) {
      const { refreshToken, replayRetentionExpiresAt, currentAccessExpiresAt, ...fields } = issueInput.parse(input);
      if (!isValidBearerFormat(refreshToken)) throw new Error("Invalid Refresh Token format");
      const retention = replayRetentionExpiresAt ?? fields.expiresAt;
      if (retention < fields.expiresAt) throw new Error("Replay retention cannot precede refresh token expiry");
      const result = await execute(
        {
          action: "issue",
          ...(currentAccessExpiresAt === undefined ? {} : { currentAccessExpiresAt }),
          family: {
            ...fields,
            replayRetentionExpiresAt: retention,
            version: 1,
            status: "active",
            currentGeneration: 1,
            currentDigest: digest(refreshToken),
          },
        },
        issueResult,
      );
      if (result.kind === "collision") throw new Error("Refresh Token issuance collision");
      return result;
    },
    async inspect(refreshToken: string, expectedClientId: string) {
      if (!isValidBearerFormat(refreshToken)) return { kind: "missing" as const };
      return await execute(
        {
          action: "inspect",
          digest: digest(refreshToken),
          clientId: identity.parse(expectedClientId),
          graceWindowMs,
        },
        inspectResult,
      );
    },
    async rotateOrClaimGrace(input: z.input<typeof rotationInput> & { gracePayload: TGracePayload }) {
      const { oldRefreshToken, newRefreshToken, ...fields } = rotationInput.parse(input);
      if (!isValidBearerFormat(oldRefreshToken)) return { kind: "missing" as const };
      if (!isValidBearerFormat(newRefreshToken)) throw new Error("Invalid replacement Refresh Token format");
      const oldDigest = digest(oldRefreshToken);
      const binding = { ...fields, oldRefreshToken, oldDigest };
      const sealedGrace = graceWindowMs > 0 ? sealGrace(prefix, binding, input.gracePayload) : undefined;
      const result = await execute(
        {
          action: "rotate",
          ...fields,
          digest: oldDigest,
          newDigest: digest(newRefreshToken),
          graceWindowMs,
          sealedGrace,
        },
        rotateResult,
      );
      if (result.kind === "collision") throw new Error("Refresh Token rotation collision");
      if (result.kind !== "grace_hit") return result;
      try {
        return {
          kind: result.kind,
          familyId: result.familyId,
          generation: result.generation,
          payload: gracePayloadSchema.parse(unsealGrace(prefix, binding, result.sealed)),
        };
      } catch {
        throw new RefreshTokenStateUnavailableError("corrupt");
      }
    },
    async revokeFamily(familyId: string) {
      return await execute({ action: "revoke", familyId: identity.parse(familyId) }, revokeResult);
    },
    async revokeOnReplay(refreshToken: string, expectedClientId: string) {
      if (!isValidBearerFormat(refreshToken)) return { kind: "missing" as const };
      return await execute(
        {
          action: "replay",
          digest: digest(refreshToken),
          clientId: identity.parse(expectedClientId),
          graceWindowMs,
        },
        replayResult,
      );
    },
    async compensateIssuedFamily(familyId: string, refreshToken: string) {
      if (!isValidBearerFormat(refreshToken)) return { kind: "missing" as const };
      return await execute(
        { action: "compensate", familyId: identity.parse(familyId), digest: digest(refreshToken) },
        compensateResult,
      );
    },
  };
}
