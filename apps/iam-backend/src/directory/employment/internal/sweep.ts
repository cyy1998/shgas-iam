import {
  buildScheduledEmploymentAudit,
  createEmploymentLifecycle,
  type EmploymentAssignmentStore,
  type EmploymentLifecycleDocumentChange,
} from "@backend/directory/assignment-resolution/employment-lifecycle";
import { createOrganizationResponsibilityAssignmentLifecycleStore } from "@backend/directory/assignment-resolution/organization-responsibility/assignment-lifecycle-store";
import { getEmploymentDate } from "@backend/directory/domain/employment/employment-date";
import type { SourceTx, SourceUnitOfWork, SqlSession } from "@backend/platform/db";
import { createAuditRepository } from "@backend/platform/db/audit";
import { extractPostgresError } from "@backend/platform/db/postgres-error";
import { firstRow } from "@backend/platform/db/query-utils";
import { employments } from "@backend/platform/db/schema/public";
import { applyTransactionTimeouts } from "@backend/platform/db/sql";
import { createAuditLogWriter } from "@backend/platform/runtime/audit";
import { LoggerSourceApp } from "@backend/platform/runtime/logger";
import { EmploymentStatus, OPEN_EMPLOYMENT_STATUSES } from "@iam/contracts-core";
import { AuditActions } from "@iam/contracts-directory";
import { and, eq, gt, inArray, isNull, lte, or } from "drizzle-orm";

const phases = ["end", "enable"] as const;
type EmploymentSweepPhase = (typeof phases)[number];
const pageSize = 100;

type SweepEmployment = Pick<
  typeof employments.$inferSelect,
  "id" | "userId" | "status" | "isDelete" | "startTime" | "endTime"
>;

function bindSweepTransition({ db }: SourceTx) {
  const assignmentStore: EmploymentAssignmentStore = createOrganizationResponsibilityAssignmentLifecycleStore(db);
  return {
    auditLogWriter: createAuditLogWriter({
      sourceApp: LoggerSourceApp.Worker,
      auditRepository: createAuditRepository(db),
    }),
    assignmentStore,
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
        if (candidates.length < pageSize) break;
        afterId = last.id;
      }
    }
    return result;
  }

  async function transition(id: number, scanDate: string, phase: EmploymentSweepPhase) {
    return await uow.transaction(async (tx) => {
      const participants = bindTransition(tx);
      const employment = await participants.lockEmployment(id);
      if (!employment) return;
      const lifecycle = createEmploymentLifecycle({ ...participants, clock }, { kind: "worker" });
      const result = await lifecycle.sweep(employment, scanDate, phase);
      if (!result) return;
      await participants.auditLogWriter.recordAuditLog(
        buildScheduledEmploymentAudit({
          eventTime: result.observedAt,
          action:
            result.outcome === "ended"
              ? AuditActions["worker.employment.end"]
              : AuditActions["worker.employment.enable"],
          targetType: "employment",
          targetId: id,
          details: { ...result.change, userId: employment.userId },
        }),
      );
      await recordUserDocumentChanges(tx, result.documentChanges);
      return result.outcome;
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

export function prepareSweepTransaction(db: SqlSession) {
  return applyTransactionTimeouts(db, { statementTimeoutMs: 5_000, lockTimeoutMs: 4_000 });
}
