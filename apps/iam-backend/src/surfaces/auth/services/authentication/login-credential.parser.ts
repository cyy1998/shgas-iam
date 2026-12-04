import { createHash } from "node:crypto";
import { CustomError } from "@backend/platform/runtime/errors";
import {
  decryptLoginCredential,
  LOGIN_CREDENTIAL_TYPE,
  type LoginCredentialPlaintext,
  WECHAT_BINDING_CREDENTIAL_TYPE,
} from "@iam/contracts-auth/login-credential";
import { InvalidLoginCredentialError } from "./login-credential.error";

export type LoginPasswordCredential = {
  username: string;
  password: string;
};

type RedisNonceStore = {
  eval: (script: string, keyCount: number, ...keysAndArgs: string[]) => Promise<unknown>;
};

export interface LoginCredentialParserDeps {
  nonceStore: RedisNonceStore;
  config: {
    privateKeysByKid: Record<string, string>;
    maxSkewMs: number;
    nonceTtlSeconds: number;
  };
}

type ParseCredentialOptions = {
  privateKeys?: Record<string, string>;
  maxSkewMs?: number;
  nonceTtlSeconds?: number;
  nonceStore?: RedisNonceStore;
};

const INVALID_CREDENTIAL_MESSAGE = "登录凭证无效";
const INVALID_CREDENTIAL_TIMESTAMP_MESSAGE = "登录凭证已过期或设备时间不正确，请校正设备时间后重试";

// Redis TIME is the single authoritative clock so window checks and nonce occupancy
// stay atomic and immune to cross-replica clock skew or in-flight write delay.
const CONSUME_LOGIN_CREDENTIAL_NONCE_SCRIPT = `
local t = redis.call('TIME')
local now = t[1] * 1000 + math.floor(t[2] / 1000)
local ts = tonumber(ARGV[1])
local maxSkewMs = tonumber(ARGV[2])
local minTtlMs = tonumber(ARGV[3])
local bindingDeadline = tonumber(ARGV[4])

if not ts or not maxSkewMs or not minTtlMs or maxSkewMs < 1 or minTtlMs < 1 then
  return 'INVALID'
end
if bindingDeadline and now >= bindingDeadline then
  return 'INVALID'
end
if math.abs(now - ts) > maxSkewMs then
  return 'EXPIRED_TIMESTAMP'
end

local acceptUntil = ts + maxSkewMs
if bindingDeadline and bindingDeadline > acceptUntil then
  acceptUntil = bindingDeadline
end

local ttlMs = math.max(math.ceil(minTtlMs), math.ceil(acceptUntil - now + 1000))
return redis.call('SET', KEYS[1], '1', 'PX', ttlMs, 'NX') and 'OK' or 'REPLAY'
`;

function invalidCredential(): never {
  throw new InvalidLoginCredentialError(INVALID_CREDENTIAL_MESSAGE);
}

function invalidCredentialTimestamp(): never {
  throw new InvalidLoginCredentialError(INVALID_CREDENTIAL_TIMESTAMP_MESSAGE);
}

function nonceKey(kid: string, nonce: string) {
  const digest = createHash("sha256").update(`${kid}:${nonce}`).digest("hex");

  return `login-credential-nonce:${digest}`;
}

function assertPositiveSafeInteger(value: number) {
  if (!Number.isSafeInteger(value) || value < 1) {
    invalidCredential();
  }
}

async function consumeNonce(params: {
  kid: string;
  nonce: string;
  ts: number;
  maxSkewMs: number;
  nonceTtlSeconds: number;
  bindingDeadline?: number;
  nonceStore: RedisNonceStore;
}) {
  const { kid, nonce, ts, maxSkewMs, nonceTtlSeconds, bindingDeadline, nonceStore } = params;
  assertPositiveSafeInteger(maxSkewMs);
  assertPositiveSafeInteger(nonceTtlSeconds);
  if (bindingDeadline !== undefined) {
    assertPositiveSafeInteger(bindingDeadline);
  }

  const outcome = await nonceStore.eval(
    CONSUME_LOGIN_CREDENTIAL_NONCE_SCRIPT,
    1,
    nonceKey(kid, nonce),
    String(ts),
    String(maxSkewMs),
    String(nonceTtlSeconds * 1000),
    bindingDeadline === undefined ? "" : String(bindingDeadline),
  );

  if (outcome === "OK") {
    return;
  }
  if (outcome === "EXPIRED_TIMESTAMP") {
    invalidCredentialTimestamp();
  }
  invalidCredential();
}

export function createLoginCredentialParser(deps: LoginCredentialParserDeps) {
  async function parsePassword(
    credential: string,
    options: ParseCredentialOptions,
    accepts: (payload: LoginCredentialPlaintext) => boolean,
    bindingDeadline?: number,
  ): Promise<LoginPasswordCredential> {
    try {
      const parsed = decryptLoginCredential(credential, options.privateKeys ?? deps.config.privateKeysByKid);
      const maxSkewMs = options.maxSkewMs ?? deps.config.maxSkewMs;
      const nonceTtlSeconds = options.nonceTtlSeconds ?? deps.config.nonceTtlSeconds;
      const nonceStore = options.nonceStore ?? deps.nonceStore;
      const { payload } = parsed;

      if (!accepts(payload)) invalidCredential();
      await consumeNonce({
        kid: parsed.kid,
        nonce: payload.nonce,
        ts: payload.ts,
        maxSkewMs,
        nonceTtlSeconds,
        bindingDeadline,
        nonceStore,
      });

      return {
        username: payload.username,
        password: payload.password,
      };
    } catch (error) {
      if (error instanceof CustomError) {
        throw error;
      }
      invalidCredential();
    }
  }

  return {
    parseLoginPasswordCredential(credential: string, options: ParseCredentialOptions = {}) {
      return parsePassword(credential, options, (payload) => payload.typ === LOGIN_CREDENTIAL_TYPE);
    },
    parseWechatBindingPasswordCredential(credential: string, request: { requestId: string; expiresAt: number }) {
      return parsePassword(
        credential,
        {},
        (payload) => payload.typ === WECHAT_BINDING_CREDENTIAL_TYPE && payload.requestId === request.requestId,
        request.expiresAt,
      );
    },
  };
}

export type LoginCredentialParser = ReturnType<typeof createLoginCredentialParser>;
