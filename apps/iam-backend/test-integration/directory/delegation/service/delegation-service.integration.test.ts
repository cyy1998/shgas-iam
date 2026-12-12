import { beforeEach, expect, test } from "bun:test";
import type { DelegationCommandContext, DelegationServiceDependencies } from "@backend/directory/delegation";
import { createDelegationService } from "@backend/directory/delegation";
import { ClientDelegationConflictError } from "@backend/directory/delegation/client-delegation";
import { createAuditRepository } from "@backend/platform/db/audit";
import { auditLogs, users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedClient, seedOrgTree, seedUser } from "@backend/platform/db/testing/seed";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import { ClientDelegationStatus } from "@iam/contracts-core";
import { captureRejection, createDeferredLatch } from "@iam/test-support/assertions";
import { waitForCondition } from "@iam/test-support/external-test-resources";
import { eq, sql } from "drizzle-orm";

const harness = useDrizzlePostgresTestHarness();
const all = { kind: "all" } as const;
const startTime = new Date("2026-08-24T08:00:00Z");
const endTime = new Date("2026-08-26T08:00:00Z");

async function seed() {
  const { db } = harness();
  const [delegator, delegatee, client] = await Promise.all([
    seedUser(db, { username: "alice" }),
    seedUser(db, { username: "bob" }),
    seedClient(db, { clientCode: "rp" }),
  ]);
  await seedOrgTree(db, { orgCode: "ROOT", children: [{ orgCode: "LEFT" }, { orgCode: "RIGHT" }] });
  return {
    delegatorId: delegator.id,
    clientId: client.id,
    input: {
      clientId: client.id,
      delegatorUsername: delegator.username,
      delegateeUsername: delegatee.username,
      orgCode: "LEFT",
      startTime,
      endTime,
    },
    admin: {
      actionPrefix: "admin",
      actor: { actorType: "user", actorUserId: delegator.id },
    } satisfies DelegationCommandContext,
    internal: {
      actionPrefix: "internal",
      actor: { actorType: "client", actorClientCode: client.clientCode },
    } satisfies DelegationCommandContext,
    self: {
      actionPrefix: "sso",
      actor: { actorType: "user", actorUserId: delegator.id },
    } satisfies DelegationCommandContext,
  };
}

const recordAudit: DelegationServiceDependencies["recordAudit"] = (tx, event) =>
  createAuditLogWriter({ sourceApp: "iam", auditRepository: createAuditRepository(tx) }).recordAuditLog(event);

function service(audit = recordAudit) {
  return createDelegationService({ db: harness().db, recordAudit: audit });
}

let f: Awaited<ReturnType<typeof seed>>;
beforeEach(async () => {
  f = await seed();
});

test("Admin, Internal and self writers all wait on the same delegator User row", async () => {
  const { db } = harness();
  const locked = Promise.withResolvers<number>();
  const release = createDeferredLatch();
  const lockTransaction = db.transaction(async (tx) => {
    const [row] = await tx
      .select({ pid: sql<number>`pg_backend_pid()` })
      .from(users)
      .where(eq(users.id, f.delegatorId))
      .for("update");
    if (!row) throw new Error("Expected the seeded delegator");
    locked.resolve(row.pid);
    await release.wait();
  });
  const pid = await Promise.race([
    locked.promise,
    lockTransaction.then(() => {
      throw new Error("The delegator lock was released before the writers started");
    }),
  ]);

  const s = service();
  const writes = Promise.allSettled([
    s.create(f.input, all, f.admin),
    s.create(f.input, { kind: "client", clientId: f.clientId }, f.internal),
    s.create({ ...f.input, delegatorUsername: undefined }, { kind: "delegator", userId: f.delegatorId }, f.self),
  ]);
  try {
    await waitForCondition(
      async () => {
        const [row] = await db.execute<{ count: number }>(sql`
          WITH RECURSIVE waiters(pid) AS (
            SELECT ${pid}::int
            UNION
            SELECT activity.pid
            FROM pg_stat_activity activity
            JOIN waiters ON waiters.pid = ANY(pg_blocking_pids(activity.pid))
            WHERE activity.datname = current_database() AND activity.wait_event_type = 'Lock'
          )
          SELECT count(*)::int FROM waiters WHERE pid <> ${pid}
        `);
        return row?.count === 3;
      },
      { timeoutMs: 2_000, description: "three writers blocked by the delegator User lock" },
    );
  } finally {
    release.release();
    await Promise.all([lockTransaction, writes]);
  }
  const outcomes = await writes;
  const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
  expect(winners).toHaveLength(1);
  for (const rejected of outcomes.filter((outcome) => outcome.status === "rejected")) {
    expect(rejected.reason).toBeInstanceOf(ClientDelegationConflictError);
  }
  const ids = winners.map(({ value }) => value.result.id);
  expect(await s.search({}, all)).toMatchObject(ids.map((id) => ({ id })));
  expect(await db.select({ targetId: auditLogs.targetId }).from(auditLogs)).toEqual(
    ids.map((id) => ({ targetId: id })),
  );
});

test.each([
  ["ROOT", "LEFT"],
  ["LEFT", "ROOT"],
])("rejects %s -> %s overlap even when paused and periods only touch", async (original, overlapping) => {
  const s = service();
  const first = await s.create({ ...f.input, orgCode: original }, all, f.admin);
  await s.update(first.result.id, { status: ClientDelegationStatus.Pause }, all, f.admin);
  const next = { ...f.input, orgCode: overlapping, startTime: endTime, endTime: new Date("2026-08-28T08:00:00Z") };
  const conflict = await captureRejection(s.create(next, all, f.admin));
  expect(conflict).toBeInstanceOf(ClientDelegationConflictError);
  expect(await s.search({}, all)).toMatchObject([{ id: first.result.id, status: ClientDelegationStatus.Pause }]);
});

test("allows the same period in sibling organization subtrees", async () => {
  const s = service();
  const left = await s.create(f.input, all, f.admin);
  const right = await s.create({ ...f.input, orgCode: "RIGHT" }, all, f.admin);
  const rows = await s.search({}, all);
  expect(rows.map(({ id }) => id).sort()).toEqual([left.result.id, right.result.id].sort());
});

test("a failure after inserting the audit rolls back both the relationship and its audit", async () => {
  const auditFailed = new Error("Injected failure after audit insert");
  const failing = service(async (tx, event) => {
    await recordAudit(tx, event);
    expect(await tx.select({ targetId: auditLogs.targetId }).from(auditLogs)).toEqual([{ targetId: event.targetId }]);
    throw auditFailed;
  });
  const failure = await captureRejection(failing.create(f.input, all, f.admin));
  expect(failure).toBe(auditFailed);
  expect(await service().search({}, all)).toEqual([]);
  expect(await harness().db.select().from(auditLogs)).toEqual([]);
});
