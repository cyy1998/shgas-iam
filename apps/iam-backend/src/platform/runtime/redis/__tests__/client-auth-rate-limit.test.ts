import { expect, mock, test } from "bun:test";
import { createClientAuthFailureLimiter } from "../client-auth-rate-limit";
import { hashFixedWindowKeyParts } from "../fixed-window-counter";

test("reads remaining block TTL and uses the same scoped Redis key to add and clear failures", async () => {
  const evaluate = mock(async (_script: string, _keyCount: number, _key: string, ..._args: string[]) => 0);
  const options = {
    redis: { eval: evaluate },
    namespace: "iam:test",
    keyPrefix: "clients",
    limit: 3,
    windowSeconds: 45,
  };
  const limiter = createClientAuthFailureLimiter(options);
  const client = "client";
  const ip = "192.0.2.10";

  expect(await limiter.checkBlocked(client, ip)).toEqual({ blocked: false });
  evaluate.mockResolvedValueOnce(19);
  expect(await limiter.checkBlocked(client, ip)).toEqual({ blocked: true, retryAfterSeconds: 19 });
  await limiter.recordFailure(client, ip);
  await limiter.clear(client, ip);

  const key = `iam:test:clients:${hashFixedWindowKeyParts(client, ip)}`;
  expect(evaluate.mock.calls.map(([, ...args]) => args)).toEqual([
    [1, key, "3"],
    [1, key, "3"],
    [1, key, "45"],
    [1, key],
  ]);

  await limiter.recordFailure("different-client", ip);
  await limiter.recordFailure(client, "192.0.2.11");
  await createClientAuthFailureLimiter({ ...options, keyPrefix: "other-clients" }).recordFailure(client, ip);
  expect(new Set(evaluate.mock.calls.map(([, , key]) => key)).size).toBe(4);
});
