import { expect, test } from "bun:test";
import {
  OrganizationResponsibilityTypeCode,
  OrganizationResponsibilityAssignmentStatus as Status,
} from "@iam/contracts-core";
import {
  buildResponsibilityAssignmentCascadeAuditDetails,
  endLockedResponsibilityAssignments,
  type LockedAssignmentEndStorePort,
} from "../assignment-lifecycle";

test("ending a locked selection changes only open assignments and reports their prior status for audit", async () => {
  const startTime = new Date("2026-01-01T00:00:00Z");
  const endTime = new Date("2026-02-01T00:00:00Z");
  const binding = { employmentId: 7, targetOrganizationId: 9, typeCode: OrganizationResponsibilityTypeCode.Head };
  const selectedAssignments = [
    { ...binding, id: 1, status: Status.Enable, startTime, endTime: null },
    { ...binding, id: 2, status: Status.Pause, startTime, endTime: null },
    { ...binding, id: 3, status: Status.Disable, startTime, endTime },
  ];
  const store: LockedAssignmentEndStorePort = {
    async updateLockedAssignmentLifecycle({ assignment, status, endTime }) {
      return {
        ...binding,
        id: assignment.id,
        startTime: assignment.startTime,
        beforeStatus: assignment.status,
        beforeEndTime: assignment.endTime,
        afterStatus: status,
        afterEndTime: endTime,
      };
    },
  };

  const changes = await endLockedResponsibilityAssignments(store, { selectedAssignments, endTime, employmentId: 7 });
  const cause = { kind: "employment", action: "end", employmentId: 7 } as const;
  expect(changes.map(({ id }) => id)).toEqual([1, 2]);
  expect(changes.map((change) => buildResponsibilityAssignmentCascadeAuditDetails(change, cause))).toEqual(
    [Status.Enable, Status.Pause].map((status) => ({
      binding,
      changed: true,
      before: { status, startTime, endTime: null },
      after: { status: Status.Disable, startTime, endTime },
      cause,
    })),
  );
});
