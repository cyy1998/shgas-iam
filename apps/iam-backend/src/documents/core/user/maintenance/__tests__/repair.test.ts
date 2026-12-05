import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { repairUserDocument } from "../repair";

test("wakes pending PostgreSQL work using the configured cutoff and reports failures", async () => {
  const now = new Date("2026-12-05T02:00:00Z");
  const stage = { selected: 1, enqueued: 1, failed: 0 };
  const result = { outbox: stage, rebuilds: stage, enqueued: 2, failed: 0 };
  const repairFailedOrStale = mock(async () => result);
  const options = {
    maintenance: { repairFailedOrStale },
    clock: { nowDate: () => now },
    logger: { info: mock() },
    config: { limit: 3, repairStaleSeconds: 60 },
  };
  expect(await repairUserDocument(options)).toEqual(result);
  expect(repairFailedOrStale).toHaveBeenCalledWith({
    staleBefore: new Date("2026-12-05T01:59:00Z"),
    limit: 3,
    signal: undefined,
  });
  repairFailedOrStale.mockResolvedValue({ ...result, failed: 1 });
  expect(await captureRejection(repairUserDocument(options))).toMatchObject({
    message: "User Document repair remains incomplete",
  });
});
