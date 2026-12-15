import { randomUUID } from "node:crypto";
import { protocolRows } from "@backend/identity/session-kernel/testing";
import type { Database } from "@backend/platform/db";
import Redis from "ioredis";
import { codeDigest, createCustomSsoState, parseAuthorizationCode } from "../protocol/state";

export * from "../internal/audit";
export * from "../redirect-url.validator";

export async function createCustomSsoPostgresTestScope(
  db: Database,
  url: string,
  trackStop?: (stop: () => Promise<void>) => void,
) {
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
    if (closePromise) throw new Error("Custom SSO PostgreSQL test scope stopped during setup");
    initialized = true;
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "Custom SSO PostgreSQL test scope setup failed");
    }
    throw error;
  }
  const namespace = `test:custom:${randomUUID()}`;
  type Action = "clientAuthCheck" | "clientAuthRecord" | "clientAuthClear";
  let fault: { after: boolean; action?: Action } | undefined;
  function identifyAction(script: string): Action | undefined {
    if (script.includes("INCR")) return "clientAuthRecord";
    if (script.includes("DEL")) return "clientAuthClear";
    return "clientAuthCheck";
  }
  const adapter = {
    async eval(script: string, keyCount: number, ...args: string[]) {
      const action = identifyAction(script);
      const current = fault && (!fault.action || fault.action === action) ? fault : undefined;
      if (current) fault = undefined;
      if (current && !current.after) throw new Error("Injected protocol state transport failure");
      const result = await redis.eval(script, keyCount, ...args);
      if (current?.after) throw new Error("Injected protocol state response loss");
      return result;
    },
  };

  const state = createCustomSsoState(db);
  const rows = protocolRows(db, "custom_sso", (client, code) => {
    const parsed = parseAuthorizationCode(code);
    if (!parsed) throw new Error("Invalid code");
    return Buffer.from(codeDigest(client, parsed), "hex");
  });
  return {
    ...rows,
    namespace,
    close,
    adapter,
    rawRedis: redis,
    readCode: state.readCode,
    readContinuation: state.readContinuation,
    redis: adapter,
    inspectCode: state.readCode,
    replaceCode: rows.patchCode,
    tokenInventory: rows.tokens,
    async inspectToken(bearer: string) {
      const record = await rows.readToken(bearer);
      return record ? { record } : null;
    },
    async independentInventory() {
      return { matching: (await rows.snapshot()).length };
    },
    failAction(action: Action, after = false) {
      fault = { action, after };
    },
  };
}
