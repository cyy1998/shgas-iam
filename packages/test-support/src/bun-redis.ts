import { afterAll, afterEach, beforeAll, beforeEach } from "bun:test";
import { createExclusiveRedisTestHarness } from "./external-test-resources.ts";

export function useExclusiveRedisTestHarness(input?: Parameters<typeof createExclusiveRedisTestHarness>[0]) {
  let harness: ReturnType<typeof createExclusiveRedisTestHarness> | undefined;
  function getHarness() {
    if (!harness) throw new Error("Exclusive Redis test harness has not started");
    return harness;
  }

  beforeAll(() => {
    harness = createExclusiveRedisTestHarness(input);
  });
  beforeEach(() => getHarness().reset());
  afterEach(() => harness?.close());
  afterAll(() => harness?.reset());
  return getHarness;
}
