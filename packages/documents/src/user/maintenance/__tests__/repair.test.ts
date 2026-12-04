import { describe, expect, mock, test } from "bun:test";
import { repairSubjectAccess, repairUserDocument } from "@iam/documents/user/maintenance";
import { captureRejection } from "@iam/test-support/assertions";

describe("User Document complete maintenance round", () => {
  test("repair reports exhausted obligations and executes only an explicitly selected retry", async () => {
    const staleBefore = new Date("2026-11-02T10:00:00Z");
    const stage = { enqueued: 0, failed: 0, exhausted: 2 };
    const repairFailedOrStale = mock(async () => stage);
    const retryPostPublication = mock(async () => ({ enqueued: 0, failed: 0, exhausted: 0 }));
    const info = mock(() => {});
    const deps = {
      maintenance: { repairFailedOrStale, retryPostPublication },
      subjectAccessRepairBacklog: { inspectRepairBacklog: async () => ({ count: 0, oldestAgeMs: null }) },
      subjectAccessRepair: {
        repairPending: async () => ({ disabled: 0, enabled: 0, deferred: 0, failed: 0, stable: 0 }),
      },
      subjectAccessTransitionReaper: { reapStalePending: async () => ({ rolledBack: 0 }) },
      subjectAccessTransitionRecovery: {
        recoverPending: async () => ({ deferred: 0, failed: 0, prepared: 0, rolledBack: 0 }),
      },
      clock: { nowDate: () => staleBefore },
      logger: { info },
      config: { limit: 10, repairStaleSeconds: 300, transitionStaleSeconds: 300 },
    };
    let failure: unknown;
    try {
      await repairUserDocument(deps, { staleBefore });
    } catch (error) {
      failure = error;
    }
    expect(failure).toMatchObject({ message: "User Document repair remains incomplete" });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining(stage),
      "User Document repair wakeups finished; wait for publication and run verification",
    );
    const report = await repairUserDocument(deps, {
      staleBefore,
      retryPostPublication: { userId: 7, version: "9" },
    });
    expect(report).toMatchObject({ exhausted: 0 });
    expect(repairFailedOrStale).toHaveBeenCalledTimes(1);
    expect(retryPostPublication).toHaveBeenCalledWith({ userId: 7, version: "9", staleBefore });
    let forceFailure: unknown;
    try {
      await repairUserDocument(deps, { staleBefore, force: true });
    } catch (error) {
      forceFailure = error;
    }
    expect(forceFailure).toMatchObject({ message: "User Document repair remains incomplete" });
    expect(repairFailedOrStale).toHaveBeenLastCalledWith({ staleBefore, limit: 10, force: true });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining({ ...stage, force: true }),
      "User Document repair wakeups finished; wait for publication and run verification",
    );
  });

  test("repair command uses configured stale window by default", async () => {
    const now = new Date("2026-07-01T00:00:00.000Z");
    const staleBefore = new Date("2026-06-30T23:55:00.000Z");
    const callOrder: string[] = [];
    const repairFailedOrStale = mock(async () => {
      callOrder.push("user-document-repair");
      return { enqueued: 2, userIds: [1, 2] };
    });
    const repairPending = mock(async () => {
      callOrder.push("subject-access-repair");
      return {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 0,
        stable: 0,
      };
    });
    const recoverPending = mock(async () => {
      callOrder.push("transition-recovery");
      return {
        deferred: 1,
        failed: 0,
        prepared: 2,
        rolledBack: 3,
      };
    });
    const reapStalePending = mock(async () => {
      callOrder.push("orphan-reap");
      return { rolledBack: 4 };
    });
    const inspectRepairBacklog = mock()
      .mockResolvedValueOnce({ count: 4, oldestAgeMs: 5_000 })
      .mockResolvedValueOnce({ count: 2, oldestAgeMs: 5_250 });
    const info = mock(() => {});

    const report = await repairUserDocument({
      maintenance: { repairFailedOrStale },
      subjectAccessRepairBacklog: { inspectRepairBacklog },
      subjectAccessRepair: { repairPending },
      subjectAccessTransitionReaper: { reapStalePending },
      subjectAccessTransitionRecovery: { recoverPending },
      clock: { nowDate: () => now },
      logger: { info },
      config: {
        limit: 10,
        repairStaleSeconds: 300,
        transitionStaleSeconds: 600,
      },
    });
    expect(report).toEqual({
      enqueued: 2,
      userIds: [1, 2],
      subjectAccess: {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 0,
        stable: 0,
      },
      transitionRecovery: {
        deferred: 1,
        failed: 0,
        prepared: 2,
        rolledBack: 3,
      },
      transitionReap: {
        rolledBack: 4,
      },
    });

    expect(reapStalePending).toHaveBeenCalledWith({
      limit: 10,
      staleAfterSeconds: 600,
    });
    expect(recoverPending).toHaveBeenCalledWith({ limit: 10 });
    expect(repairFailedOrStale).toHaveBeenCalledWith({ staleBefore, limit: 10 });
    expect(repairPending).toHaveBeenCalledWith({ limit: 10 });
    expect(inspectRepairBacklog).toHaveBeenCalledTimes(2);
    expect(callOrder.slice(0, 2)).toEqual(["orphan-reap", "transition-recovery"]);
    expect(new Set(callOrder.slice(2))).toEqual(new Set(["subject-access-repair", "user-document-repair"]));
    expect(info).toHaveBeenCalledWith(
      {
        repairBacklogCount: 4,
        repairBacklogOldestAgeMs: 5_000,
      },
      "Subject Access repair backlog observed before processing",
    );
    expect(info).toHaveBeenCalledWith(
      {
        limit: 10,
        staleAfterSeconds: 600,
      },
      "Subject Access stale transition intent reap started",
    );
    expect(info).toHaveBeenCalledWith(
      {
        rolledBack: 4,
        limit: 10,
        staleAfterSeconds: 600,
      },
      "Subject Access stale transition intents reaped",
    );
    expect(info).toHaveBeenCalledWith(
      { enqueued: 2, userIds: [1, 2], publication: "not-verified", staleBefore: staleBefore.toISOString(), limit: 10 },
      "User Document repair wakeups finished; wait for publication and run verification",
    );
    expect(info).toHaveBeenCalledWith(
      {
        deferred: 1,
        failed: 0,
        prepared: 2,
        rolledBack: 3,
        limit: 10,
      },
      "Subject Access transition recovery backlog processed",
    );
    expect(info).toHaveBeenCalledWith(
      {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 0,
        stable: 0,
        limit: 10,
        repairBacklogCount: 2,
        repairBacklogOldestAgeMs: 5_250,
      },
      "Subject Access repair backlog processed",
    );
  });

  test("repair command reports and rejects a durable post-publication recovery failure", async () => {
    const info = mock(() => {});
    const stage = { enqueued: 0, failed: 1, postPublication: { selected: 1, completed: 0, failed: 1 } };
    let failure: unknown;
    try {
      await repairUserDocument({
        maintenance: { repairFailedOrStale: async () => stage },
        subjectAccessRepairBacklog: { inspectRepairBacklog: async () => ({ count: 0, oldestAgeMs: null }) },
        subjectAccessRepair: {
          repairPending: async () => ({ disabled: 0, enabled: 0, deferred: 0, failed: 0, stable: 0 }),
        },
        subjectAccessTransitionReaper: { reapStalePending: async () => ({ rolledBack: 0 }) },
        subjectAccessTransitionRecovery: {
          recoverPending: async () => ({ deferred: 0, failed: 0, prepared: 0, rolledBack: 0 }),
        },
        clock: { nowDate: () => new Date("2026-10-26T10:00:00Z") },
        logger: { info },
        config: { limit: 10, repairStaleSeconds: 300, transitionStaleSeconds: 600 },
      });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect(failure).toMatchObject({ message: "User Document repair remains incomplete" });
    expect(info).toHaveBeenCalledWith(
      expect.objectContaining(stage),
      "User Document repair wakeups finished; wait for publication and run verification",
    );
  });

  test("repair command preserves explicit stale-before override", async () => {
    const staleBefore = new Date("2026-07-01T00:00:00.000Z");
    const repairFailedOrStale = mock(async () => ({ enqueued: 0, userIds: [] }));
    const repairPending = mock(async () => ({
      disabled: 0,
      enabled: 0,
      deferred: 0,
      failed: 0,
      stable: 0,
    }));
    const recoverPending = mock(async () => ({
      deferred: 0,
      failed: 0,
      prepared: 0,
      rolledBack: 0,
    }));
    const reapStalePending = mock(async () => ({ rolledBack: 0 }));

    await repairUserDocument(
      {
        maintenance: { repairFailedOrStale },
        subjectAccessRepairBacklog: {
          inspectRepairBacklog: async () => ({ count: 0, oldestAgeMs: null }),
        },
        subjectAccessRepair: { repairPending },
        subjectAccessTransitionReaper: { reapStalePending },
        subjectAccessTransitionRecovery: { recoverPending },
        clock: { nowDate: () => new Date("2026-07-01T00:05:00.000Z") },
        logger: { info: mock(() => {}) },
        config: {
          limit: 10,
          repairStaleSeconds: 300,
          transitionStaleSeconds: 600,
        },
      },
      { staleBefore, limit: 5 },
    );

    expect(repairFailedOrStale).toHaveBeenCalledWith({ staleBefore, limit: 5 });
    expect(reapStalePending).toHaveBeenCalledWith({
      staleAfterSeconds: 600,
      limit: 5,
    });
    expect(recoverPending).toHaveBeenCalledWith({ limit: 5 });
    expect(repairPending).toHaveBeenCalledWith({ limit: 5 });
  });

  test("repair command can service only the Subject Access backlog", async () => {
    const callOrder: string[] = [];
    const reapStalePending = mock(async () => {
      callOrder.push("orphan-reap");
      return { rolledBack: 2 };
    });
    const repairPending = mock(async () => {
      callOrder.push("repair");
      return {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 4,
        stable: 5,
      };
    });
    const recoverPending = mock(async () => {
      callOrder.push("transition-recovery");
      return {
        deferred: 6,
        failed: 0,
        prepared: 7,
        rolledBack: 8,
      };
    });
    const info = mock(() => {});
    const inspectRepairBacklog = mock()
      .mockResolvedValueOnce({
        count: 12,
        oldestAgeMs: 4_000,
        redisKey: "subject-access:v1:idx:repair",
        secret: "must-not-log",
        subjectIdentifier: "00000000-0000-4000-8000-000000000099",
        transitionId: "10000000-0000-4000-8000-000000000099",
      })
      .mockResolvedValueOnce({
        count: 5,
        oldestAgeMs: 4_250,
        redisKey: "subject-access:v1:idx:repair:age",
        secret: "still-must-not-log",
        subjectIdentifier: "00000000-0000-4000-8000-000000000098",
        transitionId: "10000000-0000-4000-8000-000000000098",
      });

    const report = await repairSubjectAccess(
      {
        subjectAccessRepairBacklog: { inspectRepairBacklog },
        subjectAccessRepair: { repairPending },
        subjectAccessTransitionReaper: { reapStalePending },
        subjectAccessTransitionRecovery: { recoverPending },
        logger: { info },
        config: { limit: 10, transitionStaleSeconds: 300 },
      },
      { limit: 7 },
    );
    expect(report).toEqual({
      subjectAccess: {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 4,
        stable: 5,
      },
      transitionRecovery: {
        deferred: 6,
        failed: 0,
        prepared: 7,
        rolledBack: 8,
      },
      transitionReap: {
        rolledBack: 2,
      },
    });

    expect(reapStalePending).toHaveBeenCalledWith({
      limit: 7,
      staleAfterSeconds: 300,
    });
    expect(recoverPending).toHaveBeenCalledWith({ limit: 7 });
    expect(repairPending).toHaveBeenCalledWith({ limit: 7 });
    expect(inspectRepairBacklog).toHaveBeenCalledTimes(2);
    expect(callOrder).toEqual(["orphan-reap", "transition-recovery", "repair"]);
    expect(info).toHaveBeenCalledTimes(5);
    expect(info).toHaveBeenCalledWith(
      {
        repairBacklogCount: 12,
        repairBacklogOldestAgeMs: 4_000,
      },
      "Subject Access repair backlog observed before processing",
    );
    expect(info).toHaveBeenCalledWith(
      {
        limit: 7,
        staleAfterSeconds: 300,
      },
      "Subject Access stale transition intent reap started",
    );
    expect(info).toHaveBeenCalledWith(
      {
        rolledBack: 2,
        limit: 7,
        staleAfterSeconds: 300,
      },
      "Subject Access stale transition intents reaped",
    );
    expect(info).toHaveBeenCalledWith(
      {
        deferred: 6,
        failed: 0,
        prepared: 7,
        rolledBack: 8,
        limit: 7,
      },
      "Subject Access transition recovery backlog processed",
    );
    expect(info).toHaveBeenCalledWith(
      {
        disabled: 1,
        enabled: 2,
        deferred: 3,
        failed: 4,
        stable: 5,
        limit: 7,
        repairBacklogCount: 5,
        repairBacklogOldestAgeMs: 4_250,
      },
      "Subject Access repair backlog processed",
    );
    expect(JSON.stringify(info.mock.calls)).not.toContain("must-not-log");
    expect(JSON.stringify(info.mock.calls)).not.toContain("000000000099");
    expect(JSON.stringify(info.mock.calls)).not.toContain("idx:repair:age");
  });

  test("repair command continues recovery when backlog metrics are unavailable", async () => {
    const callOrder: string[] = [];
    const metricsError = new Error("redis://secret@repair-metrics unavailable");
    const inspectRepairBacklog = mock(async () => {
      callOrder.push("observe-backlog");
      throw metricsError;
    });
    const reapStalePending = mock(async () => {
      callOrder.push("orphan-reap");
      return { rolledBack: 1 };
    });
    const recoverPending = mock(async () => {
      callOrder.push("transition-recovery");
      return {
        deferred: 0,
        failed: 0,
        prepared: 1,
        rolledBack: 0,
      };
    });
    const repairPending = mock(async () => {
      callOrder.push("repair");
      return {
        disabled: 0,
        enabled: 1,
        deferred: 0,
        failed: 0,
        stable: 0,
      };
    });
    const info = mock((_data: Record<string, unknown>, _message: string) => {});

    const report = await repairSubjectAccess({
      subjectAccessRepairBacklog: { inspectRepairBacklog },
      subjectAccessRepair: { repairPending },
      subjectAccessTransitionReaper: { reapStalePending },
      subjectAccessTransitionRecovery: { recoverPending },
      logger: { info },
      config: { limit: 10, transitionStaleSeconds: 300 },
    });
    expect(report).toMatchObject({
      subjectAccess: { enabled: 1 },
      transitionReap: { rolledBack: 1 },
      transitionRecovery: { prepared: 1 },
    });

    expect(callOrder).toEqual(["orphan-reap", "observe-backlog", "transition-recovery", "repair", "observe-backlog"]);
    expect(
      info.mock.calls.filter(([, message]) => message === "Subject Access repair backlog observation unavailable"),
    ).toHaveLength(2);
    expect(JSON.stringify(info.mock.calls)).not.toContain("redis://");
  });

  test("retrying after a post-reap crash does not duplicate the released intent", async () => {
    const crash = new Error("crashed after transition reap");
    const reapStalePending = mock().mockResolvedValueOnce({ rolledBack: 1 }).mockResolvedValueOnce({ rolledBack: 0 });
    const recoverPending = mock().mockRejectedValueOnce(crash).mockResolvedValueOnce({
      deferred: 0,
      failed: 0,
      prepared: 0,
      rolledBack: 0,
    });
    const repairPending = mock(async () => ({
      disabled: 0,
      enabled: 0,
      deferred: 0,
      failed: 0,
      stable: 0,
    }));
    const info = mock((_data: Record<string, unknown>, _message: string) => {});
    const deps = {
      subjectAccessRepairBacklog: {
        inspectRepairBacklog: mock(async () => ({ count: 0, oldestAgeMs: null })),
      },
      subjectAccessRepair: { repairPending },
      subjectAccessTransitionReaper: { reapStalePending },
      subjectAccessTransitionRecovery: { recoverPending },
      logger: { info },
      config: { limit: 10, transitionStaleSeconds: 300 },
    };

    const error = await captureRejection(repairSubjectAccess(deps));
    expect(error).toBe(crash);
    const report = await repairSubjectAccess(deps);
    expect(report).toMatchObject({
      transitionReap: { rolledBack: 0 },
    });

    expect(reapStalePending).toHaveBeenCalledTimes(2);
    expect(recoverPending).toHaveBeenCalledTimes(2);
    expect(repairPending).toHaveBeenCalledTimes(1);
    expect(
      info.mock.calls.filter(([, message]) => message === "Subject Access repair backlog observed before processing"),
    ).toHaveLength(2);
    expect(info.mock.calls.filter(([, message]) => message === "Subject Access repair backlog processed")).toHaveLength(
      1,
    );
  });
});

for (const subjectAccessOnly of [false, true]) {
  test(`cancellation after transition reclaim starts no later repair work (${subjectAccessOnly ? "Subject Access" : "complete"})`, async () => {
    const controller = new AbortController();
    const cancellation = new Error("invocation canceled");
    let laterWork = 0;
    const deps = {
      maintenance: {
        repairFailedOrStale: async () => {
          laterWork++;
          return { enqueued: 0 };
        },
      },
      subjectAccessRepairBacklog: {
        inspectRepairBacklog: async () => {
          laterWork++;
          return { count: 0, oldestAgeMs: null };
        },
      },
      subjectAccessRepair: {
        repairPending: async () => {
          laterWork++;
          return { disabled: 0, enabled: 0, deferred: 0, failed: 0, stable: 0 };
        },
      },
      subjectAccessTransitionReaper: {
        reapStalePending: async () => {
          controller.abort(cancellation);
          return { rolledBack: 1 };
        },
      },
      subjectAccessTransitionRecovery: {
        recoverPending: async () => {
          laterWork++;
          return { deferred: 0, failed: 0, prepared: 0, rolledBack: 0 };
        },
      },
      clock: { nowDate: () => new Date("2026-11-02T10:00:00Z") },
      logger: { info() {} },
      config: { limit: 10, repairStaleSeconds: 300, transitionStaleSeconds: 300 },
    };
    let failure: unknown;
    try {
      if (subjectAccessOnly) await repairSubjectAccess(deps, { signal: controller.signal });
      else await repairUserDocument(deps, { signal: controller.signal });
    } catch (error) {
      failure = error;
    }
    expect(failure).toBe(cancellation);
    expect(laterWork).toBe(0);
  });
}
