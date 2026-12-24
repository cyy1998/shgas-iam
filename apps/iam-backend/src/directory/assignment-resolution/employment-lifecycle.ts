import {
  assertValidEmploymentPeriod,
  type EmploymentPeriod,
  getEmploymentDate,
  getEmploymentStatusForDate,
} from "@backend/directory/domain/employment/employment-date";
import { type AdminAuditContext, type AuditLogWriter, buildAdminResourceAudit } from "@backend/platform/runtime/audit";
import { EmploymentStatus, isOpenEmploymentStatus } from "@iam/contracts-core";
import { ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS } from "@iam/contracts-directory";
import type { AuditLogInput } from "@iam/contracts-directory/audit";
import {
  buildResponsibilityAssignmentCascadeAuditDetails,
  endLockedResponsibilityAssignments,
  type LockedAssignmentLifecycleStore,
  type OrganizationResponsibilityAssignmentWriteTarget,
  pauseLockedResponsibilityAssignments,
  type ResponsibilityAssignmentCascadeCause,
} from "./organization-responsibility/assignment-lifecycle";

type LockedEmployment = EmploymentPeriod & {
  id: number;
  userId: number;
  isDelete: boolean;
  status: EmploymentStatus;
};

type EmploymentEndPeriod = { startTime: string | null; endTime: string };

export interface EndedEmployment {
  employmentId: number;
  fromStatus: EmploymentStatus;
  toStatus: EmploymentStatus.Disable;
  previousPeriod: EmploymentPeriod;
  finalPeriod: EmploymentEndPeriod;
}

export type EmploymentLifecycleDocumentChange = {
  readonly kind: "employment" | "organization-responsibility-assignment";
  readonly userId: number;
};

export interface EmploymentAssignmentStore extends LockedAssignmentLifecycleStore {
  lockAssignmentsForEmployments(input: {
    employmentIds: readonly number[];
    command: "pause" | "end";
  }): Promise<OrganizationResponsibilityAssignmentWriteTarget[]>;
}

type EmploymentLifecycleDeps = {
  employmentStore: {
    updateEmploymentRecord: (
      id: number,
      patch: Partial<EmploymentPeriod & { status: EmploymentStatus; isPrimary: false; description: string | null }>,
    ) => Promise<{ id: number } | null>;
  };
  assignmentStore: EmploymentAssignmentStore;
  auditLogWriter: AuditLogWriter;
  clock: { nowDate: () => Date };
};

type AuditOrigin = { kind: "admin"; auditContext?: AdminAuditContext } | { kind: "worker" };
type EndCommand = { action: "end" } | { action: "transfer"; newEmploymentEndTime: string | null };
type DateCommand =
  | { action: "resume" }
  | { action: "editPeriod"; period: EmploymentPeriod; description?: string | null };

export function buildScheduledEmploymentAudit(
  event: Pick<AuditLogInput, "eventTime" | "action" | "targetType" | "targetId" | "details">,
): AuditLogInput {
  return {
    ...event,
    outcome: "success",
    actorType: "system",
    actorSystemKey: "employment-lifecycle",
    details: { ...event.details, trigger: "schedule" },
  };
}

/** Bind to the caller's transaction. The caller locks the complete Employment selection before invoking a transition. */
export function createEmploymentLifecycle(
  { employmentStore, assignmentStore, auditLogWriter, clock }: EmploymentLifecycleDeps,
  origin: AuditOrigin,
) {
  async function lockOpenAssignments(employmentIds: readonly number[]) {
    return await assignmentStore.lockAssignmentsForEmployments({ employmentIds, command: "end" });
  }

  async function lockEnabledAssignments(employmentIds: readonly number[]) {
    return await assignmentStore.lockAssignmentsForEmployments({ employmentIds, command: "pause" });
  }

  async function cascade(
    selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[],
    cause: ResponsibilityAssignmentCascadeCause,
    { command, eventTime }: { command: "end"; eventTime: Date } | { command: "pause"; eventTime?: Date },
  ) {
    const changes =
      command === "end"
        ? await endLockedResponsibilityAssignments(assignmentStore, { selectedAssignments, endTime: eventTime })
        : await pauseLockedResponsibilityAssignments(assignmentStore, selectedAssignments);

    const action = ORGANIZATION_RESPONSIBILITY_ASSIGNMENT_AUDIT_ACTIONS[command];
    for (const change of changes) {
      const targetType = "organization_responsibility_assignment";
      const details = buildResponsibilityAssignmentCascadeAuditDetails(change, cause);
      await auditLogWriter.recordAuditLog(
        origin.kind === "admin"
          ? buildAdminResourceAudit(
              action,
              { type: targetType, id: change.id },
              details,
              origin.auditContext,
              eventTime,
            )
          : buildScheduledEmploymentAudit({ action, targetType, targetId: change.id, details, eventTime }),
      );
    }
    return changes.length > 0;
  }

  async function writeEnd(
    employment: LockedEmployment,
    operationDate: string,
    startTime: string | null,
    description?: string | null,
  ) {
    if (employment.isDelete || !isOpenEmploymentStatus(employment.status))
      throw new Error("Locked Employment is not open");
    const finalPeriod = {
      startTime: startTime !== null && startTime >= operationDate ? null : startTime,
      endTime: operationDate,
    };
    const updated = await employmentStore.updateEmploymentRecord(employment.id, {
      status: EmploymentStatus.Disable,
      ...finalPeriod,
      isPrimary: false,
      ...(description !== undefined && { description }),
    });
    if (updated === null) throw new Error("Locked Employment end returned no row");
    return {
      employmentId: employment.id,
      fromStatus: employment.status,
      toStatus: EmploymentStatus.Disable,
      previousPeriod: { startTime: employment.startTime, endTime: employment.endTime },
      finalPeriod,
    } satisfies EndedEmployment;
  }

  async function writeOpen(
    employment: LockedEmployment,
    status: Exclude<EmploymentStatus, EmploymentStatus.Disable>,
    period: EmploymentPeriod = employment,
    description?: string | null,
  ) {
    if (employment.isDelete || !isOpenEmploymentStatus(employment.status))
      throw new Error("Locked Employment is not open");
    const previousPeriod = { startTime: employment.startTime, endTime: employment.endTime };
    const finalPeriod = { startTime: period.startTime, endTime: period.endTime };
    const patch = {
      ...(employment.status !== status && { status }),
      ...(previousPeriod.startTime !== finalPeriod.startTime && { startTime: finalPeriod.startTime }),
      ...(previousPeriod.endTime !== finalPeriod.endTime && { endTime: finalPeriod.endTime }),
      ...(description !== undefined && { description }),
    };
    const changed = Object.keys(patch).length > 0;
    if (changed && (await employmentStore.updateEmploymentRecord(employment.id, patch)) === null)
      throw new Error("Locked Employment update returned no row");
    return { changed, fromStatus: employment.status, toStatus: status, previousPeriod, finalPeriod };
  }

  async function endOne(
    employment: LockedEmployment,
    {
      date,
      observedAt,
      assignments,
    }: {
      date: string;
      observedAt: Date;
      assignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    },
    action: "end" | "transfer" | "resume" | "editPeriod",
    startTime = employment.startTime,
    description?: string | null,
  ) {
    const change = await writeEnd(employment, date, startTime, description);
    const assignmentsChanged = await cascade(
      assignments,
      { kind: "employment", action, employmentId: employment.id },
      { command: "end", eventTime: observedAt },
    );
    return { change, documentChanges: documentChanges(employment.userId, true, assignmentsChanged) };
  }

  async function end(employment: LockedEmployment, command: EndCommand) {
    const assignments = await lockOpenAssignments([employment.id]);
    const transactionTime = clock.nowDate();
    const operationDate = getEmploymentDate(transactionTime);
    if (command.action === "transfer") {
      assertValidEmploymentPeriod({ startTime: operationDate, endTime: command.newEmploymentEndTime });
    }
    const result = await endOne(
      employment,
      { assignments, date: operationDate, observedAt: transactionTime },
      command.action,
    );
    return { ...result, operationDate, transactionTime };
  }

  async function pause(employment: LockedEmployment) {
    const assignments = await lockEnabledAssignments([employment.id]);
    const change = await writeOpen(employment, EmploymentStatus.Pause);
    const assignmentsChanged = await cascade(
      assignments,
      { kind: "employment", action: "pause", employmentId: employment.id },
      { command: "pause" },
    );
    return { change, documentChanges: documentChanges(employment.userId, change.changed, assignmentsChanged) };
  }

  async function resolveDateTransition(
    employment: LockedEmployment,
    period: EmploymentPeriod,
    preservePause: boolean,
    observedAt: Date,
  ) {
    const statusForDate = (date: string) => getEmploymentStatusForDate(period, date, { preservePause });
    let date = getEmploymentDate(observedAt);
    let status = statusForDate(date);
    let assignments: OrganizationResponsibilityAssignmentWriteTarget[] = [];
    if (status === EmploymentStatus.Disable || mustPauseAssignments(employment.status, status)) {
      assignments = await lockOpenAssignments([employment.id]);
      observedAt = clock.nowDate();
      date = getEmploymentDate(observedAt);
      status = statusForDate(date);
    }
    return { status, date, observedAt, assignments };
  }

  async function changeForDate(employment: LockedEmployment, command: DateCommand) {
    const period = command.action === "editPeriod" ? command.period : employment;
    const preservePause = command.action === "editPeriod" && employment.status === EmploymentStatus.Pause;
    const description = command.action === "editPeriod" ? command.description : undefined;
    const transition = await resolveDateTransition(employment, period, preservePause, clock.nowDate());
    const { status, observedAt, assignments } = transition;
    if (status === EmploymentStatus.Disable) {
      const { change, documentChanges } = await endOne(
        employment,
        transition,
        command.action,
        period.startTime,
        description,
      );
      const { fromStatus, toStatus, previousPeriod, finalPeriod } = change;
      return {
        change: { changed: true, fromStatus, toStatus, previousPeriod, finalPeriod },
        observedAt,
        documentChanges,
      };
    }
    const change = await writeOpen(employment, status, period, description);
    const assignmentsChanged =
      mustPauseAssignments(employment.status, status) &&
      (await cascade(
        assignments,
        { kind: "employment", action: command.action, employmentId: employment.id },
        { command: "pause", eventTime: observedAt },
      ));
    return {
      change,
      observedAt,
      documentChanges: documentChanges(employment.userId, change.changed, assignmentsChanged),
    };
  }

  async function sweep(employment: LockedEmployment, scanDate: string, phase: "end" | "enable") {
    if (employment.isDelete || !isOpenEmploymentStatus(employment.status)) return;
    const observedAfterEmploymentLock = clock.nowDate();
    if (getEmploymentDate(observedAfterEmploymentLock) !== scanDate) return;
    const transition = await resolveDateTransition(
      employment,
      employment,
      employment.status === EmploymentStatus.Pause,
      observedAfterEmploymentLock,
    );
    const { status, date, observedAt } = transition;
    if (date !== scanDate) return;
    if (status === EmploymentStatus.Disable) {
      const { change, documentChanges } = await endOne(employment, transition, "end");
      return { outcome: "ended" as const, change: { ...change, changed: true }, observedAt, documentChanges };
    }
    if (phase !== "enable" || employment.status !== EmploymentStatus.Pending || status !== EmploymentStatus.Enable)
      return;
    const change = await writeOpen(employment, status);
    return {
      outcome: "enabled" as const,
      change,
      observedAt,
      documentChanges: documentChanges(employment.userId, change.changed, false),
    };
  }

  async function resign(input: {
    userId: number;
    employments: readonly LockedEmployment[];
    recheckScope: () => Promise<void>;
  }) {
    const { userId, employments, recheckScope } = input;
    const assignments = await lockOpenAssignments(employments.map(({ id }) => id));
    await recheckScope();
    const transactionTime = clock.nowDate();
    const operationDate = getEmploymentDate(transactionTime);
    const endedEmployments: EndedEmployment[] = [];
    for (const employment of employments) {
      if (employment.userId !== userId || employment.isDelete)
        throw new Error("Locked Employment does not belong to the end target");
      if (employment.status !== EmploymentStatus.Disable) {
        endedEmployments.push(await writeEnd(employment, operationDate, employment.startTime));
      }
    }
    const assignmentsChanged = await cascade(
      assignments,
      { kind: "user", action: "resignation", userId },
      { command: "end", eventTime: transactionTime },
    );
    return {
      endedEmployments,
      transactionTime,
      documentChanges: documentChanges(userId, endedEmployments.length > 0, assignmentsChanged),
    };
  }

  async function endForDeletion<T extends LockedEmployment>(input: {
    employments: readonly T[];
    assignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    cause: Extract<ResponsibilityAssignmentCascadeCause, { action: "delete" }>;
  }) {
    const transactionTime = clock.nowDate();
    const operationDate = getEmploymentDate(transactionTime);
    const endedEmployments: { employment: T; change: EndedEmployment }[] = [];
    for (const employment of input.employments) {
      const change = await writeEnd(employment, operationDate, employment.startTime);
      endedEmployments.push({ employment, change });
    }
    await cascade(input.assignments, input.cause, { command: "end", eventTime: transactionTime });
    return { endedEmployments, transactionTime };
  }

  return { end, pause, changeForDate, sweep, resign, endForDeletion };
}

function mustPauseAssignments(fromStatus: EmploymentStatus, toStatus: EmploymentStatus) {
  return (
    (toStatus === EmploymentStatus.Pause && fromStatus !== EmploymentStatus.Pause) ||
    (fromStatus === EmploymentStatus.Enable && toStatus === EmploymentStatus.Pending)
  );
}

function documentChanges(userId: number, employmentChanged: boolean, assignmentsChanged: boolean) {
  const changes: EmploymentLifecycleDocumentChange[] = [];
  if (employmentChanged) changes.push({ kind: "employment", userId });
  if (assignmentsChanged) changes.push({ kind: "organization-responsibility-assignment", userId });
  return changes;
}
