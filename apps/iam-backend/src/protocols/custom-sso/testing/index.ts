import { randomUUID } from "node:crypto";
import { createMaintenanceInventory, createMaintenanceRemoval } from "@backend/identity/session-kernel/maintenance";
import Redis from "ioredis";
import { codeDigest, createCustomSsoState } from "../protocol/state";
import { createCustomSsoTokenState, tokenDigest } from "../protocol/token-state";

export * from "../internal/audit";
export * from "../redirect-url.validator";

export async function createCustomSsoRedisTestScope(url: string, trackStop?: (stop: () => Promise<void>) => void) {
  const redis = new Redis(url, { maxRetriesPerRequest: 0, retryStrategy: () => null });
  let closePromise: Promise<void> | undefined;
  let initialized = false;
  function close() {
    closePromise ??= (async () => {
      const ended =
        redis.status === "end" ? Promise.resolve() : new Promise<void>((resolve) => redis.once("end", resolve));
      try {
        if (initialized && redis.status !== "end") await redis.quit();
      } finally {
        redis.disconnect();
        await ended;
      }
    })();
    return closePromise;
  }
  try {
    trackStop?.(close);
    await redis.ping();
    if (closePromise) throw new Error("Custom SSO Redis test scope stopped during setup");
    initialized = true;
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Custom SSO Redis test scope setup failed");
    }
    throw error;
  }
  const namespace = `test:custom:${randomUUID()}`;
  const prefix = `${namespace}:custom-sso:v1:`;
  type Action =
    | "consume"
    | "saveToken"
    | "saveTombstone"
    | "removeToken"
    | "revokeToken"
    | "refreshInspect"
    | "refreshRotate"
    | "clientAuthCheck"
    | "clientAuthRecord"
    | "clientAuthClear";
  let fault: { after: boolean; action?: Action } | undefined;
  let interception: { action: Action; callback: () => Promise<void>; before?: boolean } | undefined;
  function actionFor(script: string, key: string | undefined, refreshRequest: string | undefined): Action | undefined {
    if (key?.startsWith(`${namespace}:custom-sso:client-auth-failures:`)) {
      if (script.includes("TTL")) return "clientAuthCheck";
      if (script.includes("INCR")) return "clientAuthRecord";
      if (script === "return redis.call('DEL',KEYS[1])") return "clientAuthClear";
    }
    if (key === prefix && refreshRequest?.startsWith('{"action":"inspect",')) return "refreshInspect";
    if (key === prefix && refreshRequest?.startsWith('{"action":"rotate",')) return "refreshRotate";
    if (script.includes("GETDEL")) return "consume";
    if (script.includes("return 'removed'")) return "removeToken";
    if (key?.startsWith(`${prefix}code-used:`)) return "saveTombstone";
    if (key?.startsWith(`${prefix}token:`)) {
      if (script.includes("'NX'")) return "saveToken";
      if (script === "return redis.call('DEL',KEYS[1])") return "revokeToken";
    }
  }
  const adapter = {
    async eval(script: string, keyCount: number, ...args: string[]) {
      const action = actionFor(script, args[0], keyCount === 0 ? args[2] : undefined);
      const current = fault && (!fault.action || fault.action === action) ? fault : undefined;
      if (current) fault = undefined;
      if (current && !current.after) throw new Error("Injected protocol state transport failure");
      if (interception?.before && interception.action === action) {
        const callback = interception.callback;
        interception = undefined;
        await callback();
      }
      const result = await redis.eval(script, keyCount, ...args);
      if (interception && interception.action === action) {
        const callback = interception.callback;
        interception = undefined;
        await callback();
      }
      if (current?.after) throw new Error("Injected protocol state response loss");
      return result;
    },
  };
  const state = createCustomSsoState(adapter, namespace);
  const tokens = createCustomSsoTokenState(adapter, namespace);
  return {
    redis: adapter,
    failNext(after = false) {
      fault = { after };
    },
    failAction(action: Action, after = false) {
      fault = { after, action };
    },
    afterAction(action: Action, callback: () => Promise<void>) {
      interception = { action, callback };
    },
    beforeAction(action: Action, callback: () => Promise<void>) {
      interception = { action, callback, before: true };
    },
    namespace,
    inspectCode: state.readCode,
    inspectToken: tokens.read,
    saveToken: tokens.save,
    removeToken: tokens.remove,
    maintenance: createMaintenanceRemoval(redis, `${namespace}:custom-sso:`),
    async independentInventory() {
      const reader = new Redis(url, { maxRetriesPerRequest: 0, retryStrategy: () => null });
      try {
        return await createMaintenanceInventory(reader, `${namespace}:custom-sso:`).inventory({ limit: 1000 });
      } finally {
        reader.disconnect();
      }
    },
    async seedLegacyTokenIndex(bearer: string) {
      const token = await tokens.read(bearer);
      if (!token) throw new Error("Token fixture missing");
      await redis.set(`${prefix}token-id:${token.record.tokenId}`, tokenDigest(bearer), "PXAT", token.record.expiresAt);
    },
    async tokenKeyExpiries(bearer: string, tokenId: string) {
      return await Promise.all([
        redis.pexpiretime(`${prefix}token:${tokenDigest(bearer)}`),
        redis.pexpiretime(`${prefix}token-id:${tokenId}`),
      ]);
    },
    async removeTokenTtl(bearer: string) {
      await redis.persist(`${namespace}:custom-sso:v1:token:${tokenDigest(bearer)}`);
    },
    async corruptToken(bearer: string) {
      await redis.set(`${namespace}:custom-sso:v1:token:${tokenDigest(bearer)}`, "broken", "KEEPTTL");
    },
    async replaceToken(bearer: string, patch: object) {
      const token = await tokens.read(bearer);
      if (!token) throw new Error("Token fixture missing");
      await redis.set(
        `${namespace}:custom-sso:v1:token:${tokenDigest(bearer)}`,
        JSON.stringify({ ...token.record, ...patch }),
        "KEEPTTL",
      );
    },
    async tokenInventory() {
      const keys = await redis.keys(`${namespace}:custom-sso:v1:token:*`);
      return await Promise.all(
        keys.map(async (key) => ({ raw: await redis.get(key), expiresAt: await redis.pexpiretime(key) })),
      );
    },
    async corruptCode(clientCode: string, code: string) {
      const record = await state.readCode(clientCode, code);
      if (!record) throw new Error("Code fixture missing");
      const key = `${prefix}code:${codeDigest(clientCode, record)}`;
      await redis.set(key, "broken", "KEEPTTL");
    },
    async replaceCode(clientCode: string, code: string, patch: object) {
      const record = await state.readCode(clientCode, code);
      if (!record) throw new Error("Code fixture missing");
      const key = `${prefix}code:${codeDigest(clientCode, record)}`;
      await redis.set(key, JSON.stringify({ ...record, ...patch }), "KEEPTTL");
    },
    close,
  };
}
