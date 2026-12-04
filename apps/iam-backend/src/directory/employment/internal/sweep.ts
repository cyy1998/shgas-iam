import {
  type EmploymentLifecycleDocumentChange,
  endLockedEmployments,
  updateLockedEmployment,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import {
  buildResponsibilityAssignmentCascadeAuditDetails,
  endLockedResponsibilityAssignments,
} from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import { getEmploymentDate, getEmploymentStatusForDate } from "@backend/directory/domain/employment/employment-date";
import { createAuditLogWriter, createAuditRepository } from "@backend/platform/db/audit";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import { employments } from "@backend/platform/db/schema/public";
import { LoggerSourceApp } from "@backend/platform/runtime/logger";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/unit-of-work";
import { EmploymentStatus, isOpenEmploymentStatus, OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { AuditActions, ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS } from "@iam/contracts-directory";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import { and, eq, gt, inArray, isNull, lte, or, sql } from "drizzle-orm";

const phases = ["end", "enable"] as const;
type EmploymentSweepPhase = (typeof phases)[number];
const pageSize = 100;

type SweepEmployment = Pick<
  typeof employments.$inferSelect,
  "id" | "userId" | "status" | "isDelete" | "startTime" | "endTime"
>;

function bindSweepTransition({ db }: SourceTx) {
  const audit = createAuditLogWriter({ sourceApp: LoggerSourceApp.Worker, auditRepository: createAuditRepository(db) });
  const { lockAssignmentsForEmployment, updateLockedAssignmentLifecycle } =
    createOrganizationResponsibilityAssignmentLifecycleStore(db);
  return {
    async lockEmployment(id: number): Promise<SweepEmployment | null> {
      return firstRow(await db.select().from(employments).where(eq(employments.id, id)).for("update"));
    },
    employmentStore: {
      async updateEmploymentRecord(
        id: number,
        patch: Partial<Pick<typeof employments.$inferInsert, "status" | "isPrimary" | "startTime" | "endTime">>,
      ) {
        return firstRow(
          await db.update(employments).set(patch).where(eq(employments.id, id)).returning({ id: employments.id }),
        );
      },
    },
    assignments: { lockAssignmentsForEmployment, updateLockedAssignmentLifecycle },
    async recordAudit(event: Pick<AuditLogInput, "eventTime" | "action" | "targetType" | "targetId" | "details">) {
      await audit.recordAuditLog({
        ...event,
        outcome: "success",
        actorType: "system",
        actorSystemKey: "employment-lifecycle",
      });
    },
  };
}

type SweepOptions = {
  uow: SourceUnitOfWork;
  clock: { nowDate: () => Date };
  logger: { error: (context: object, message: string) => void };
  recordUserDocumentChanges: (tx: SourceTx, changes: readonly EmploymentLifecycleDocumentChange[]) => Promise<void>;
};

export function createSweep(
  { uow, clock, logger, recordUserDocumentChanges }: SweepOptions,
  bindTransition = bindSweepTransition,
  readCandidates = selectCandidates,
) {
  async function execute(date: string, signal: AbortSignal) {
    const result = { ended: 0, enabled: 0, failed: 0 };
    const sameDay = () => date === getEmploymentDate(clock.nowDate());
    for (const phase of phases) {
      let afterId: number | undefined;
      while (!signal.aborted && sameDay()) {
        const candidates = await uow.transaction(({ db }) => readCandidates(db, date, phase, afterId));
        const last = candidates.at(-1);
        if (!last) break;
        for (const { id } of candidates) {
          if (signal.aborted || !sameDay()) return result;
          try {
            const outcome = await transition(id, date, phase);
            if (outcome) result[outcome]++;
          } catch (error) {
            result.failed++;
            logger.error(
              {
                event: "employment.lifecycle.transition_failed",
                date,
                employmentId: id,
                phase,
                errorType: error instanceof Error ? error.name : "UnknownError",
                postgres: extractPostgresError(error) ?? undefined,
              },
              "scheduled Employment transition failed",
            );
          }
        }
        afterId = last.id;
      }
    }
    return result;
  }

  async function transition(id: number, scanDate: string, phase: EmploymentSweepPhase) {
    return await uow.transaction(async (tx) => {
      const { lockEmployment, employmentStore, assignments, recordAudit } = bindTransition(tx);
      const employment = await lockEmployment(id);
      if (!employment || employment.isDelete || !isOpenEmploymentStatus(employment.status)) return;
      const observedAfterEmploymentLock = clock.nowDate();
      if (getEmploymentDate(observedAfterEmploymentLock) !== scanDate) return;
      const desiredStatus = getEmploymentStatusForDate(employment, scanDate, {
        preservePause: employment.status === EmploymentStatus.Pause,
      });
      if (desiredStatus === EmploymentStatus.Disable) {
        const selectedAssignments = await assignments.lockAssignmentsForEmployment({
          employmentId: id,
          command: "end",
        });
        // An assignment may have been created before we acquired the Employment lock.
        const observedAt = clock.nowDate();
        const operationDate = getEmploymentDate(observedAt);
        if (operationDate !== scanDate) return;
        const result = await endLockedEmployments(employmentStore, {
          userId: employment.userId,
          employments: [employment],
          operationDate,
          async endSelectedAssignments() {
            const changes = await endLockedResponsibilityAssignments(assignments, {
              employmentId: id,
              selectedAssignments,
              endTime: observedAt,
            });
            for (const change of changes) {
              await recordAudit({
                eventTime: observedAt,
                action: ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS.end,
                targetType: "organization_responsibility_assignment",
                targetId: change.id,
                details: {
                  ...buildResponsibilityAssignmentCascadeAuditDetails(change, {
                    kind: "employment",
                    action: "end",
                    employmentId: id,
                  }),
                  trigger: "schedule",
                },
              });
            }
            return changes.length > 0;
          },
        });
        const [change] = result.endedEmployments;
        if (!change) throw new Error("Locked due Employment was not ended");
        await recordAudit({
          eventTime: observedAt,
          action: AuditActions["worker.employment.end"],
          targetType: "employment",
          targetId: id,
          details: {
            ...change,
            userId: employment.userId,
            changed: true,
            trigger: "schedule",
          },
        });
        await recordUserDocumentChanges(tx, result.documentChanges);
        return "ended";
      }

      if (
        phase !== "enable" ||
        employment.status !== EmploymentStatus.Pending ||
        desiredStatus !== EmploymentStatus.Enable
      )
        return;
      const { documentChanges, ...change } = await updateLockedEmployment(employmentStore, {
        employment,
        status: desiredStatus,
      });
      await recordAudit({
        eventTime: observedAfterEmploymentLock,
        action: AuditActions["worker.employment.enable"],
        targetType: "employment",
        targetId: id,
        details: {
          ...change,
          userId: employment.userId,
          trigger: "schedule",
        },
      });
      await recordUserDocumentChanges(tx, documentChanges);
      return "enabled";
    });
  }

  return { execute };
}

async function selectCandidates(db: SqlSession, date: string, phase: EmploymentSweepPhase, afterId?: number) {
  return await db
    .select({ id: employments.id })
    .from(employments)
    .where(
      and(
        afterId === undefined ? undefined : gt(employments.id, afterId),
        eq(employments.isDelete, false),
        phase === "end"
          ? and(inArray(employments.status, OPEN_EMPLOYMENT_STATUSES), lte(employments.endTime, date))
          : and(
              eq(employments.status, EmploymentStatus.Pending),
              or(isNull(employments.startTime), lte(employments.startTime, date)),
              or(isNull(employments.endTime), gt(employments.endTime, date)),
            ),
      ),
    )
    .orderBy(employments.id)
    .limit(pageSize);
}

export async function prepareSweepTransaction(db: SqlSession) {
  // Preserve stricter deployment limits and leave the connection's defaults intact.
  await db.execute(sql`SELECT
    set_config('statement_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('statement_timeout')::interval)*1000,0),5000),5000
    )::bigint::text || 'ms',true),
    set_config('lock_timeout', least(
      coalesce(nullif(extract(epoch FROM current_setting('lock_timeout')::interval)*1000,0),4000),4000
    )::bigint::text || 'ms',true)`);
}
