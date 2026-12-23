import { expect, test } from "bun:test";
import type { UserDocumentSourceChange } from "@backend/directory/source-changes";
import type { SourceTx } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import type { Employment } from "@backend/platform/db/schema/public";
import { createUnitOfWork } from "@backend/platform/unit-of-work";
import { OrganizationResponsibilityAssignmentStatus as AssignmentStatus, EmploymentStatus } from "@iam/contracts-core";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { captureRejection } from "@iam/test-support/assertions";
import { drizzle } from "drizzle-orm/postgres-js";
import { createEndEmployment } from "../internal/end";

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
    logger: { warn: () => undefined },
    createTxPorts: (db, { observability }) => ({ db, observability }),
  });
  const command = createEndEmployment(
    {
      clock: { nowDate: () => now },
      uow,
      async recordUserDocumentChanges(tx, sourceChanges) {
        expect(tx.db).toBe(db);
        changes.push(...sourceChanges);
        events.push("document-enqueue");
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
        assignmentStore: {
          async lockAssignmentsForEmployments(input) {
            expect(input).toEqual({ employmentIds: [employment.id], command: "end" });
            events.push("lock assignments");
            return [
              {
                id: 1,
                employmentId: employment.id,
                targetOrganizationId: employment.orgId,
                typeCode: "head",
                status: AssignmentStatus.Enable,
                startTime: now,
                endTime: null,
              },
            ];
          },
          async updateLockedAssignmentLifecycle({ assignment, status, endTime }) {
            events.push("end assignments");
            return {
              ...assignment,
              beforeStatus: assignment.status,
              beforeEndTime: assignment.endTime,
              afterStatus: status,
              afterEndTime: endTime,
            };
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
    "audit",
    "document-enqueue",
    "commit",
  ]);
  expect(audits).toMatchObject([
    {
      action: "admin.organization_responsibility_assignment.end",
      targetId: 1,
      eventTime: now,
    },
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
  expect(events).toEqual(["lock employment"]);
});

test("an already ended Employment retains its cutoff and records only the intent audit", async () => {
  const historicalEnd = "2026-08-20";
  const { command, events, audits } = setup({
    lockedEmployment: { ...employment, status: EmploymentStatus.Disable, endTime: historicalEnd, isPrimary: false },
  });

  expect(await command.execute({ employmentId: employment.id })).toEqual({ changed: false, result: null });
  expect(events).toEqual(["lock employment", "audit", "commit"]);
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

test("a post-commit task failure preserves Employment End success", async () => {
  const { command, events } = setup({
    afterCommit(tx) {
      tx.afterCommit.bestEffort("test effect", () => {
        throw new Error("unavailable");
      });
    },
  });

  const result = await command.execute({ employmentId: employment.id });
  expect(result).toEqual({ changed: true, result: null });
  expect(events.at(-1)).toBe("commit");
});

test("a document enqueue failure discards registered work", async () => {
  const sentinel = new Error("document-enqueue unavailable");
  let taskRan = false;
  const { command, events } = setup({
    afterCommit(tx) {
      tx.afterCommit.bestEffort("test effect", () => {
        taskRan = true;
      });
    },
    failAfterRecording: sentinel,
  });

  const error = await captureRejection(command.execute({ employmentId: employment.id }));
  expect(error).toBe(sentinel);
  expect(events.at(-1)).toBe("document-enqueue");
  expect(taskRan).toBe(false);
});
