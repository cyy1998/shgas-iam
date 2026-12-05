import { expect, mock, test } from "bun:test";
import { repairSubjectAccess, repairUserDocument } from "@backend/documents/core/user/maintenance";
import { captureRejection } from "@iam/test-support/assertions";

const now = new Date("2026-07-01T00:00:00.000Z");
const defaultStale = new Date("2026-06-30T23:55:00.000Z");
const noBacklog = { count: 0, oldestAgeMs: null };
const noAccess = { disabled: 0, enabled: 0, deferred: 0, failed: 0, stable: 0 };
const noRecovery = { deferred: 0, failed: 0, prepared: 0, rolledBack: 0 };
const unfinished = { message: "User Document repair remains incomplete" };
const publicationLog = "User Document repair wakeups finished; wait for publication and run verification";
const backlogLog = "Subject Access repair backlog observed before processing";
const accessLog = "Subject Access repair backlog processed";

function fixture({
  documents = { enqueued: 0 },
  access = noAccess,
  recovery = noRecovery,
  reaped = 0,
  order = [] as string[],
}: {
  documents?: Awaited<ReturnType<Parameters<typeof repairUserDocument>[0]["maintenance"]["repairFailedOrStale"]>>;
  access?: typeof noAccess;
  recovery?: typeof noRecovery;
  reaped?: number;
  order?: string[];
} = {}) {
  const repairFailedOrStale = mock(async () => {
    order.push("documents");
    return documents;
  });
  const repairPending = mock(async () => {
    order.push("access");
    return access;
  });
  const recoverPending = mock(async () => {
    order.push("recover");
    return recovery;
  });
  const reapStalePending = mock(async () => {
    order.push("reap");
    return { rolledBack: reaped };
  });
  const inspectRepairBacklog = mock(async (): Promise<{ count: number; oldestAgeMs: number | null }> => noBacklog);
  const info = mock((_data: Record<string, unknown>, _message: string) => {});
  const deps = {
    maintenance: { repairFailedOrStale },
    subjectAccessRepairBacklog: { inspectRepairBacklog },
    subjectAccessRepair: { repairPending },
    subjectAccessTransitionReaper: { reapStalePending },
    subjectAccessTransitionRecovery: { recoverPending },
    clock: { nowDate: () => now },
    logger: { info },
    config: { limit: 10, repairStaleSeconds: 300, transitionStaleSeconds: 600 },
  };
  return { deps, repairFailedOrStale, repairPending, recoverPending, reapStalePending, inspectRepairBacklog, info };
}

test("repair reports exhausted obligations and executes only an explicitly selected retry", async () => {
  const stage = { enqueued: 0, failed: 0, exhausted: 2 };
  const { deps, repairFailedOrStale, info } = fixture({ documents: stage });
  const retryPostPublication = mock(async () => ({ enqueued: 0, failed: 0, exhausted: 0 }));
  const repair = { ...deps, maintenance: { ...deps.maintenance, retryPostPublication } };
  const staleBefore = now;

  expect(await captureRejection(repairUserDocument(repair, { staleBefore }))).toMatchObject(unfinished);
  expect(info).toHaveBeenCalledWith(expect.objectContaining(stage), publicationLog);
  expect(
    await repairUserDocument(repair, { staleBefore, retryPostPublication: { userId: 7, version: "9" } }),
  ).toMatchObject({ exhausted: 0 });
  expect(repairFailedOrStale).toHaveBeenCalledTimes(1);
  expect(retryPostPublication).toHaveBeenCalledWith({ userId: 7, version: "9", staleBefore });

  expect(await captureRejection(repairUserDocument(repair, { staleBefore, force: true }))).toMatchObject(unfinished);
  expect(repairFailedOrStale).toHaveBeenLastCalledWith({ staleBefore, limit: 10, force: true });
  expect(info).toHaveBeenCalledWith(expect.objectContaining({ ...stage, force: true }), publicationLog);
});

test("rejects an invalid targeted retry before reaping Subject Access transitions", async () => {
  const { deps, reapStalePending } = fixture();
  const retryPostPublication = mock(async () => ({ enqueued: 0, failed: 0, exhausted: 0 }));
  const failure = await captureRejection(
    repairUserDocument(
      { ...deps, maintenance: { ...deps.maintenance, retryPostPublication } },
      { retryPostPublication: { userId: 7, version: "01" } },
    ),
  );
  expect(failure).toBeInstanceOf(TypeError);
  expect(reapStalePending).not.toHaveBeenCalled();
  expect(retryPostPublication).not.toHaveBeenCalled();
});

test("repair rejects and reports a failed durable post-publication stage", async () => {
  const stage = { enqueued: 0, failed: 1, postPublication: { selected: 1, completed: 0, failed: 1 } };
  const { deps, info } = fixture({ documents: stage });
  expect(await captureRejection(repairUserDocument(deps))).toMatchObject(unfinished);
  expect(info).toHaveBeenCalledWith(expect.objectContaining(stage), publicationLog);
});

test.each([
  ["configured stale window and limit", {}, defaultStale, 10],
  ["explicit stale cutoff and limit", { staleBefore: now, limit: 5 }, now, 5],
] as const)("uses %s for the complete repair round", async (_, options, staleBefore, limit) => {
  const order: string[] = [];
  const documents = { enqueued: 2, userIds: [1, 2] };
  const access = { ...noAccess, disabled: 1, enabled: 2, deferred: 3 };
  const recovery = { ...noRecovery, deferred: 1, prepared: 2, rolledBack: 3 };
  const { deps, info, inspectRepairBacklog, reapStalePending, recoverPending, repairFailedOrStale, repairPending } =
    fixture({ order, documents, access, recovery, reaped: 4 });
  inspectRepairBacklog.mockResolvedValueOnce({ count: 4, oldestAgeMs: 5_000 });
  inspectRepairBacklog.mockResolvedValueOnce({ count: 2, oldestAgeMs: 5_250 });
  const staleAfterSeconds = 600;

  const report = await repairUserDocument(deps, options);
  expect(report).toEqual({
    ...documents,
    subjectAccess: access,
    transitionRecovery: recovery,
    transitionReap: { rolledBack: 4 },
  });
  expect(reapStalePending).toHaveBeenCalledWith({ limit, staleAfterSeconds });
  expect(recoverPending).toHaveBeenCalledWith({ limit });
  expect(repairFailedOrStale).toHaveBeenCalledWith({ staleBefore, limit });
  expect(repairPending).toHaveBeenCalledWith({ limit });
  expect(inspectRepairBacklog).toHaveBeenCalledTimes(2);
  expect(order.slice(0, 2)).toEqual(["reap", "recover"]);
  expect(order.slice(2).toSorted()).toEqual(["access", "documents"]);
  expect(info).toHaveBeenCalledWith({ repairBacklogCount: 4, repairBacklogOldestAgeMs: 5_000 }, backlogLog);
  expect(info).toHaveBeenCalledWith(
    { limit, staleAfterSeconds },
    "Subject Access stale transition intent reap started",
  );
  expect(info).toHaveBeenCalledWith(
    { rolledBack: 4, limit, staleAfterSeconds },
    "Subject Access stale transition intents reaped",
  );
  expect(info).toHaveBeenCalledWith(
    { ...documents, publication: "not-verified", staleBefore: staleBefore.toISOString(), limit },
    publicationLog,
  );
  expect(info).toHaveBeenCalledWith({ ...recovery, limit }, "Subject Access transition recovery backlog processed");
  expect(info).toHaveBeenCalledWith(
    { ...access, limit, repairBacklogCount: 2, repairBacklogOldestAgeMs: 5_250 },
    accessLog,
  );
});

test("repairs only Subject Access and discloses only aggregate backlog metrics", async () => {
  const order: string[] = [];
  const access = { disabled: 1, enabled: 2, deferred: 3, failed: 4, stable: 5 };
  const recovery = { deferred: 6, failed: 0, prepared: 7, rolledBack: 8 };
  const { deps, repairFailedOrStale, info, inspectRepairBacklog, reapStalePending, recoverPending, repairPending } =
    fixture({ order, access, recovery, reaped: 2 });
  const privateFields = {
    redisKey: "subject-access:v1:idx:repair:age",
    secret: "must-not-log",
    subjectIdentifier: "00000000-0000-4000-8000-000000000099",
    transitionId: "10000000-0000-4000-8000-000000000098",
  };
  inspectRepairBacklog.mockResolvedValueOnce({ ...privateFields, count: 12, oldestAgeMs: 4_000 });
  inspectRepairBacklog.mockResolvedValueOnce({ ...privateFields, count: 5, oldestAgeMs: 4_250 });

  const report = await repairSubjectAccess(deps, { limit: 7 });
  expect(report).toEqual({ subjectAccess: access, transitionRecovery: recovery, transitionReap: { rolledBack: 2 } });
  expect(reapStalePending).toHaveBeenCalledWith({ limit: 7, staleAfterSeconds: 600 });
  expect(recoverPending).toHaveBeenCalledWith({ limit: 7 });
  expect(repairPending).toHaveBeenCalledWith({ limit: 7 });
  expect(repairFailedOrStale).not.toHaveBeenCalled();
  expect(order).toEqual(["reap", "recover", "access"]);
  expect(info).toHaveBeenCalledTimes(5);
  expect(info).toHaveBeenCalledWith({ repairBacklogCount: 12, repairBacklogOldestAgeMs: 4_000 }, backlogLog);
  expect(info).toHaveBeenCalledWith(
    { ...access, limit: 7, repairBacklogCount: 5, repairBacklogOldestAgeMs: 4_250 },
    accessLog,
  );
  const logs = JSON.stringify(info.mock.calls);
  for (const value of Object.values(privateFields)) expect(logs).not.toContain(value);
});

test("continues recovery when backlog metrics are unavailable", async () => {
  const order: string[] = [];
  const { deps, info, inspectRepairBacklog } = fixture({
    order,
    access: { ...noAccess, enabled: 1 },
    recovery: { ...noRecovery, prepared: 1 },
    reaped: 1,
  });
  inspectRepairBacklog.mockImplementation(async () => {
    order.push("observe");
    throw new Error("redis://secret@repair-metrics unavailable");
  });

  const report = await repairSubjectAccess(deps);
  expect(report).toMatchObject({
    subjectAccess: { enabled: 1 },
    transitionReap: { rolledBack: 1 },
    transitionRecovery: { prepared: 1 },
  });
  expect(order).toEqual(["reap", "observe", "recover", "access", "observe"]);
  expect(
    info.mock.calls.filter(([, message]) => message === "Subject Access repair backlog observation unavailable"),
  ).toHaveLength(2);
  expect(JSON.stringify(info.mock.calls)).not.toContain("redis://");
});

test("retrying after a post-reap crash does not duplicate the released intent", async () => {
  const crash = new Error("crashed after transition reap");
  const { deps, info, reapStalePending, recoverPending, repairPending } = fixture();
  reapStalePending.mockResolvedValueOnce({ rolledBack: 1 });
  recoverPending.mockRejectedValueOnce(crash);

  expect(await captureRejection(repairSubjectAccess(deps))).toBe(crash);
  expect(await repairSubjectAccess(deps)).toMatchObject({ transitionReap: { rolledBack: 0 } });
  expect(reapStalePending).toHaveBeenCalledTimes(2);
  expect(recoverPending).toHaveBeenCalledTimes(2);
  expect(repairPending).toHaveBeenCalledTimes(1);
  expect(info.mock.calls.filter(([, message]) => message === backlogLog)).toHaveLength(2);
  expect(info.mock.calls.filter(([, message]) => message === accessLog)).toHaveLength(1);
});

test.each([
  ["Subject Access", repairSubjectAccess],
  ["complete", repairUserDocument],
] as const)("%s repair stops after cancellation during transition reap", async (_, repair) => {
  const controller = new AbortController();
  const cancellation = new Error("invocation canceled");
  const order: string[] = [];
  const { deps, reapStalePending, inspectRepairBacklog } = fixture({ order });
  reapStalePending.mockImplementation(async () => {
    controller.abort(cancellation);
    return { rolledBack: 1 };
  });

  expect(await captureRejection(repair(deps, { signal: controller.signal }))).toBe(cancellation);
  expect(order).toEqual([]);
  expect(inspectRepairBacklog).not.toHaveBeenCalled();
});
