import { isOpenOrganizationResponsibilityAssignmentStatus } from "@backend/directory/domain/organization-responsibility";
import {
  OrganizationResponsibilityAssignmentStatus,
  type OrganizationResponsibilityTypeCode,
} from "@iam/contracts-core";

/** Current rows returned only after the complete selected Assignment set is locked. */
export interface OrganizationResponsibilityAssignmentWriteTarget {
  id: number;
  employmentId: number;
  targetOrganizationId: number;
  typeCode: OrganizationResponsibilityTypeCode;
  status: OrganizationResponsibilityAssignmentStatus;
  startTime: Date;
  endTime: Date | null;
}

export interface OrganizationResponsibilityAssignmentLifecycleChange {
  id: number;
  employmentId: number;
  targetOrganizationId: number;
  typeCode: OrganizationResponsibilityTypeCode;
  startTime: Date;
  beforeStatus: OrganizationResponsibilityAssignmentStatus;
  beforeEndTime: Date | null;
  afterStatus: OrganizationResponsibilityAssignmentStatus;
  afterEndTime: Date | null;
}

export type ResponsibilityAssignmentCascadeCause =
  | { kind: "employment"; action: "pause" | "end" | "transfer" | "resume" | "editPeriod"; employmentId: number }
  | { kind: "user"; action: "resignation"; userId: number }
  | { kind: "organization" | "position"; action: "delete"; id: number; batchId: string };

export function buildResponsibilityAssignmentCascadeAuditDetails(
  change: OrganizationResponsibilityAssignmentLifecycleChange,
  cause: ResponsibilityAssignmentCascadeCause,
) {
  return {
    binding: {
      employmentId: change.employmentId,
      targetOrganizationId: change.targetOrganizationId,
      typeCode: change.typeCode,
    },
    changed: true,
    before: { status: change.beforeStatus, startTime: change.startTime, endTime: change.beforeEndTime },
    after: { status: change.afterStatus, startTime: change.startTime, endTime: change.afterEndTime },
    cause,
  };
}

export interface LockedAssignmentLifecycleStore {
  updateLockedAssignmentLifecycle: (input: {
    assignment: OrganizationResponsibilityAssignmentWriteTarget;
    status: OrganizationResponsibilityAssignmentStatus.Disable | OrganizationResponsibilityAssignmentStatus.Pause;
    endTime: Date | null;
  }) => Promise<OrganizationResponsibilityAssignmentLifecycleChange>;
}

/** End only the locked Assignments that are still Open and return the changes for caller-owned audit. */
export async function endLockedResponsibilityAssignments(
  store: LockedAssignmentLifecycleStore,
  input: {
    selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[];
    endTime: Date;
  },
): Promise<OrganizationResponsibilityAssignmentLifecycleChange[]> {
  const changes: OrganizationResponsibilityAssignmentLifecycleChange[] = [];
  for (const assignment of input.selectedAssignments) {
    if (!isOpenOrganizationResponsibilityAssignmentStatus(assignment.status)) continue;
    changes.push(
      await store.updateLockedAssignmentLifecycle({
        assignment,
        status: OrganizationResponsibilityAssignmentStatus.Disable,
        endTime: input.endTime,
      }),
    );
  }
  return changes;
}

export async function pauseLockedResponsibilityAssignments(
  store: LockedAssignmentLifecycleStore,
  selectedAssignments: readonly OrganizationResponsibilityAssignmentWriteTarget[],
): Promise<OrganizationResponsibilityAssignmentLifecycleChange[]> {
  const changes: OrganizationResponsibilityAssignmentLifecycleChange[] = [];
  for (const assignment of selectedAssignments) {
    if (assignment.status !== OrganizationResponsibilityAssignmentStatus.Enable) continue;
    changes.push(
      await store.updateLockedAssignmentLifecycle({
        assignment,
        status: OrganizationResponsibilityAssignmentStatus.Pause,
        endTime: assignment.endTime,
      }),
    );
  }
  return changes;
}
