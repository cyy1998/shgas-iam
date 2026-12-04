import { describe, expect, mock, test } from "bun:test";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const transitionId = "10000000-0000-4000-8000-000000000001";

describe("Subject Access repair backlog", () => {
  test("continues claiming after a Redis script batch only cleaned stale index entries", async () => {
    let claimAttempt = 0;
    const evalScript = mock(async () => {
      claimAttempt += 1;
      return claimAttempt === 1
        ? ["retry_after_cleanup"]
        : [subjectIdentifier, transitionId, "enabled", "worker-a", "1", "200"];
    });
    const store = createRedisSubjectAccessStore({
      redis: {
        eval: evalScript,
        get: async () => null,
      },
    });

    expect(
      await store.claimRepairSubject({
        leaseDurationMs: 100,
        leaseToken: "worker-a",
      }),
    ).toMatchObject({
      subjectIdentifier: subjectIdentifier,
      transitionId: transitionId,
    });
    expect(evalScript).toHaveBeenCalledTimes(2);
  });

  test("reads a redacted backlog metric snapshot from the Redis adapter", async () => {
    const evalScript = mock(async () => ["2", "75"]);
    const store = createRedisSubjectAccessStore({
      keyPrefix: "iam:test:subject-access:",
      redis: {
        eval: evalScript,
        get: async () => null,
      },
    });

    expect(await store.inspectRepairBacklog()).toEqual({
      count: 2,
      oldestAgeMs: 75,
    });
    expect(evalScript).toHaveBeenCalledWith(
      expect.stringContaining("subject-access:inspect-repair-backlog"),
      2,
      "iam:test:subject-access:idx:repair",
      "iam:test:subject-access:idx:repair:age",
    );
  });
});
