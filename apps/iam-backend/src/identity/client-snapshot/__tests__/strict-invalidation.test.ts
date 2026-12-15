import { expect, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { createStrictClientCacheInvalidation } from "../index";

test("严格驱逐一次删除四个 Client 别名，不回读，DEL 错误传给调用方", async () => {
  const calls: string[][] = [];
  const failure = new Error("DEL unavailable");
  const invalidate = createStrictClientCacheInvalidation({
    redis: {
      async del(...keys) {
        calls.push(keys);
        throw failure;
      },
    },
  });
  const error = await captureRejection(invalidate({ clientCode: "gds", clientSecret: "test-secret" }));
  expect(error).toBe(failure);
  expect(calls).toEqual([
    [
      "client-cache:v1:client:gds",
      "client-cache:v1:credential:gds",
      "client-cache:v1:code:gds",
      "client-cache:v1:secret:test-secret",
    ],
  ]);
});
