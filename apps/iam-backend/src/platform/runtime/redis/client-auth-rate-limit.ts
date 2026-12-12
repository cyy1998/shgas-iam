import {
  createFixedWindowCounter,
  hashFixedWindowKeyParts,
  parseFixedWindowCounterConfig,
} from "./fixed-window-counter";

type ClientAuthFailureBlock = { blocked: false } | { blocked: true; retryAfterSeconds: number };

export function createClientAuthFailureLimiter(options: {
  redis: { eval: (script: string, keyCount: number, ...args: string[]) => Promise<unknown> };
  namespace: string;
  keyPrefix: string;
  limit?: number;
  windowSeconds?: number;
}) {
  const { namespace, limit, windowSeconds } = parseFixedWindowCounterConfig(options);
  const counter = createFixedWindowCounter(options.redis, { limit, windowSeconds });

  function key(clientId: string, ip: string) {
    return `${namespace}:${options.keyPrefix}:${hashFixedWindowKeyParts(clientId, ip)}`;
  }

  return {
    async checkBlocked(clientId: string, ip: string): Promise<ClientAuthFailureBlock> {
      const ttl = await counter.retryAfterSeconds(key(clientId, ip));
      return ttl === 0 ? { blocked: false } : { blocked: true, retryAfterSeconds: ttl };
    },
    recordFailure: (clientId: string, ip: string) => counter.increment(key(clientId, ip)),
    clear: (clientId: string, ip: string) => counter.clear(key(clientId, ip)),
  };
}
