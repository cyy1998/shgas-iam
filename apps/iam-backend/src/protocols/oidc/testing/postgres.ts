import { randomUUID } from "node:crypto";
import { protocolRows } from "@backend/identity/session-kernel/testing";
import type { Database } from "@backend/platform/db";
import Redis from "ioredis";
import { codeDigest, createOidcState, parseOidcCode } from "../state";

/** Owner-only state observation and faults. Tests do not reimplement persistence or a Redis server. */
export async function createOidcPostgresTestScope(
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
    if (closePromise) throw new Error("OIDC PostgreSQL test scope stopped during setup");
    initialized = true;
  } catch (error) {
    try {
      await close();
    } catch (closeError) {
      throw new AggregateError([error, closeError], "OIDC PostgreSQL test scope setup failed");
    }
    throw error;
  }
  const namespace = `iam-oidc-test:${randomUUID()}`;
  type Action = "clientAuthCheck" | "clientAuthRecord" | "clientAuthClear";
  let fault: { action: Action; after: boolean } | undefined;
  function identifyAction(script: string): Action | undefined {
    if (script.includes("INCR")) return "clientAuthRecord";
    if (script.includes("DEL")) return "clientAuthClear";
    return "clientAuthCheck";
  }
  let before: { action: Action; callback: () => Promise<void> } | undefined;
  let after: typeof before;
  const adapter = {
    async eval(script: string, count: number, ...args: string[]) {
      const action = identifyAction(script);
      const current = action && fault?.action === action ? fault : undefined;
      if (current) fault = undefined;
      if (current && !current.after) throw new Error("Injected OIDC request failure");
      if (before && before.action === action) {
        const cb = before.callback;
        before = undefined;
        await cb();
      }
      const result = await redis.eval(script, count, ...args);
      if (after && after.action === action) {
        const cb = after.callback;
        after = undefined;
        await cb();
      }
      if (current?.after) throw new Error("Injected OIDC response loss");
      return result;
    },
  };

  const state = createOidcState(db);
  const rows = protocolRows(db, "oidc", (client, code) => {
    const parsed = parseOidcCode(code);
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
    beforeNext(action: Action, callback: () => Promise<void>) {
      before = { action, callback };
    },
    afterNext(action: Action, callback: () => Promise<void>) {
      after = { action, callback };
    },
    redis,
    failNext(action: Action, after = false) {
      fault = { action, after };
    },
  };
}
