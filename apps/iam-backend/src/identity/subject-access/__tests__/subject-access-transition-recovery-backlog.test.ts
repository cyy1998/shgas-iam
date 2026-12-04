import { describe, expect, mock, test } from "bun:test";
import { createRedisSubjectAccessStore } from "@backend/identity/subject-access/redis";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const transitionId = "10000000-0000-4000-8000-000000000001";

describe("Subject Access transition recovery backlog", () => {
  test("parses a production Redis recovery lease with its independent fence", async () => {
    const evalScript = mock(async () => [subjectIdentifier, transitionId, "worker-a", "3", "250"]);
    const store = createRedisSubjectAccessStore({
      redis: {
        eval: evalScript,
        get: async () => null,
      },
      transitionRecoveryDelayMs: 50,
    });

    expect(
      await store.claimTransitionRecovery({
        leaseDurationMs: 100,
        leaseToken: "worker-a",
      }),
    ).toEqual({
      subjectIdentifier,
      transitionId,
      leaseToken: "worker-a",
      fence: 3,
      leaseUntil: 250,
    });
  });
});
