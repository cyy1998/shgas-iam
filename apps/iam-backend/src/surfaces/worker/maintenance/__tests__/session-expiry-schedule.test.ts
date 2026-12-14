import { expect, mock, test } from "bun:test";
import { startSessionExpirySchedule } from "../session-expiry-schedule";

test("expiry cleanup retries after a failure and drains the active batch on shutdown", async () => {
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  const logger = { info: mock(), error: mock() };
  let runs = 0;
  const schedule = startSessionExpirySchedule({
    logger,
    intervalMs: 1,
    async cleanup(signal) {
      if (++runs === 1) throw new Error("unavailable");
      started.resolve(signal);
      await finish.promise;
      return { deleted: { access_token: 1 }, hasMore: false };
    },
  });
  const signal = await started.promise;
  const closed = schedule.close();
  expect(signal.aborted).toBe(true);
  expect(logger.info).not.toHaveBeenCalled();
  finish.resolve();
  await closed;
  expect(logger.info).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(runs).toBe(2);
});
