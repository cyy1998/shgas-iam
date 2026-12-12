import { expect, mock, test } from "bun:test";
import { isRetryableServiceUnavailable } from "@iam/contracts-core";
import { createCustomSsoClientAuthRateLimiter } from "../client-auth-rate-limit";

test("scopes the Redis counter to the namespace, Client Code and IP and reports its remaining TTL", async () => {
  const evaluate = mock(async (_script: string, _keyCount: number, _key: string, ..._args: string[]) => 0);
  const limiter = createCustomSsoClientAuthRateLimiter({ redis: { eval: evaluate }, namespace: "test" });
  const ip = "192.0.2.10";
  expect(await limiter.checkBlocked("client", ip)).toEqual({ blocked: false });
  evaluate.mockResolvedValueOnce(13);
  expect(await limiter.checkBlocked("client", ip)).toEqual({ blocked: true, retryAfterSeconds: 13 });
  await limiter.recordFailure("client", ip);
  await limiter.clear("client", ip);

  const key = evaluate.mock.calls[0]?.[2];
  if (key === undefined) throw new Error("Expected a Redis counter key");
  expect(key).toMatch(/^test:custom-sso:client-auth-failures:[\w-]+$/u);
  expect(evaluate.mock.calls.map(([, keyCount, key, ...args]) => [keyCount, key, ...args])).toEqual([
    [1, key, "5"],
    [1, key, "5"],
    [1, key, "60"],
    [1, key],
  ]);

  await limiter.checkBlocked("other", ip);
  await limiter.checkBlocked("client", "192.0.2.11");
  expect(new Set(evaluate.mock.calls.map(([, , key]) => key)).size).toBe(3);
});

test.each(["checkBlocked", "recordFailure", "clear"] as const)(
  "classifies a Redis %s failure as retryable without exposing its cause",
  async (action) => {
    const limiter = createCustomSsoClientAuthRateLimiter({
      redis: {
        async eval() {
          throw new Error("redis://private");
        },
      },
      namespace: "test",
    });
    let failure: unknown;
    try {
      await limiter[action]("client", "192.0.2.10");
    } catch (error) {
      failure = error;
    }
    expect(isRetryableServiceUnavailable(failure)).toBe(true);
    expect(failure).toMatchObject({ message: "Custom SSO client authentication rate limit unavailable" });
  },
);

test("rejects an invalid TTL reply as retryable", async () => {
  const limiter = createCustomSsoClientAuthRateLimiter({
    redis: {
      async eval() {
        return null;
      },
    },
    namespace: "test",
  });
  let failure: unknown;
  try {
    await limiter.checkBlocked("client", "192.0.2.10");
  } catch (error) {
    failure = error;
  }
  expect(isRetryableServiceUnavailable(failure)).toBe(true);
});
