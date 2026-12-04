import { expect, test } from "bun:test";
import { AdminMutationCommittedError } from "@backend/directory/admin/mutation";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import { relations } from "@backend/platform/db/relations";
import type { Employment } from "@backend/platform/db/schema/public";
import {
  consumeTransactionRollbackConfirmation,
  createUnitOfWork,
  type SourceTx,
} from "@backend/platform/unit-of-work";
import { EmploymentStatus } from "@iam/contracts-core";
import { DirectoryErrorCode } from "@iam/contracts-directory";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import { drizzle } from "drizzle-orm/postgres-js";
import { createEndEmployment } from "../admin-commands";

const now = new Date("2026-09-06T16:00:00Z");
const employment: Employment = {
  id: 10,
  userId: 11,
  orgId: 12,
  posId: 13,
  status: EmploymentStatus.Enable,
  isPrimary: true,
  isDelete: false,
  startTime: "2026-08-01",
  endTime: null,
  description: null,
  createTime: now,
  updateTime: now,
};

function setup(
  options: { lockedEmployment?: Employment; afterCommit?: (tx: SourceTx) => void; failAfterRecording?: Error } = {},
) {
  const events: string[] = [];
  const audits: AuditLogInput[] = [];
  const changes: UserDocumentSourceChange[] = [];
  const db = Object.assign(drizzle.mock({ relations }), {
    rollback(): never {
      throw new Error("Unexpected explicit rollback");
    },
    async setTransaction() {
      throw new Error("Unexpected transaction configuration");
    },
  });
  const uow = createUnitOfWork({
    db: {
      async transaction<T>(run: (session: typeof db) => Promise<T>) {
        const result = await run(db);
        events.push("commit");
        return result;
      },
    },
    logger: { error: () => undefined, warn: () => undefined },
    createTxPorts: (db, { observability }) => ({ db, observability }),
  });
  const command = createEndEmployment(
    {
      clock: { nowDate: () => now },
      uow,
      async recordUserDocumentChange(tx, change, ...relatedChanges) {
        expect(tx.db).toBe(db);
        changes.push(change, ...relatedChanges);
        events.push("outbox");
        options.afterCommit?.(tx);
        if (options.failAfterRecording) throw options.failAfterRecording;
      },
    },
    (tx) => {
      expect(tx.db).toBe(db);
      const lockedEmployment = options.lockedEmployment ?? employment;
      return {
        employmentStore: {
          async lockEmploymentById(id) {
            expect(id).toBe(employment.id);
            events.push("lock employment");
            return lockedEmployment;
          },
          async updateEmploymentRecord(id, patch) {
            expect(id).toBe(employment.id);
            events.push("update employment");
            return { ...lockedEmployment, ...patch };
          },
        },
        responsibilityParentLifecycle: {
          async lockAssignmentsForEmployment() {
            events.push("lock assignments");
            return [];
          },
          async endOpenAssignmentsForEmployment() {
            events.push("end assignments");
            return true;
          },
        },
        auditLogWriter: {
          async recordAuditLog(audit) {
            events.push("audit");
            audits.push(audit);
          },
        },
      };
    },
  );
  return { command, events, audits, changes };
}

test("locks Employment before Assignments and records the end and both document changes before commit", async () => {
  const { command, events, audits, changes } = setup();

  expect(await command.execute({ employmentId: employment.id })).toEqual({ changed: true, result: null });
  expect(events).toEqual([
    "lock employment",
    "lock assignments",
    "update employment",
    "end assignments",
    "audit",
    "outbox",
    "commit",
  ]);
  expect(audits).toMatchObject([
    {
      action: "admin.employment.end",
      targetId: employment.id,
      eventTime: now,
      details: {
        changed: true,
        fromStatus: EmploymentStatus.Enable,
        toStatus: EmploymentStatus.Disable,
        previousPeriod: { startTime: "2026-08-01", endTime: null },
        finalPeriod: { startTime: "2026-08-01", endTime: "2026-09-07" },
      },
    },
  ]);
  expect(changes).toEqual([
    { kind: "employment", userId: employment.userId },
    { kind: "organization-responsibility-assignment", userId: employment.userId },
  ]);
});

test("conceals the Employment when its locked organization is outside HR scope", async () => {
  const denial = new Error("conceal target");
  const { command, events } = setup({ lockedEmployment: { ...employment, orgId: 99 } });

  const error = await captureRejection(
    command.execute(
      { employmentId: employment.id },
      {
        authorization: {
          kind: "scoped",
          organizationIds: [employment.orgId],
          denyMutation(input) {
            expect(input).toEqual({
              operationId: "admin.employment.end",
              resourceIdentifier: employment.id,
              reason: "RESOURCE_OUT_OF_SCOPE",
              concealExistence: true,
            });
            throw denial;
          },
        },
      },
    ),
  );
  expect(error).toBe(denial);
  expect(events).toEqual(["lock employment", "lock assignments"]);
});

test("an already ended Employment retains its cutoff and records only the intent audit", async () => {
  const historicalEnd = "2026-08-20";
  const { command, events, audits } = setup({
    lockedEmployment: { ...employment, status: EmploymentStatus.Disable, endTime: historicalEnd, isPrimary: false },
  });

  expect(await command.execute({ employmentId: employment.id })).toEqual({ changed: false, result: null });
  expect(events).toEqual(["lock employment", "lock assignments", "audit", "commit"]);
  expect(audits).toMatchObject([
    {
      action: "admin.employment.end",
      details: {
        changed: false,
        fromStatus: EmploymentStatus.Disable,
        toStatus: EmploymentStatus.Disable,
        endTime: historicalEnd,
      },
    },
  ]);
});

test("a required task failure reports committed Employment End", async () => {
  const { command, events } = setup({
    afterCommit(tx) {
      tx.afterCommit.required("required test effect", () => {
        throw new Error("unavailable");
      });
    },
  });

  const error = await captureRejection(command.execute({ employmentId: employment.id }));
  expect(error).toBeInstanceOf(AdminMutationCommittedError);
  expect(error).toMatchObject({ code: DirectoryErrorCode.AdminMutationCommitted });
  expect(events.at(-1)).toBe("commit");
});

test("an Outbox recording failure preserves rollback confirmation and discards registered work", async () => {
  const sentinel = new Error("outbox unavailable");
  let taskRan = false;
  const { command, events } = setup({
    afterCommit(tx) {
      tx.afterCommit.required("required test effect", () => {
        taskRan = true;
      });
    },
    failAfterRecording: sentinel,
  });

  const error = await captureRejection(command.execute({ employmentId: employment.id }));
  expect(error).toBe(sentinel);
  expect(consumeTransactionRollbackConfirmation(error)).toBe(true);
  expect(events.at(-1)).toBe("outbox");
  expect(taskRan).toBe(false);
});
