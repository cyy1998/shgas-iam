import { expect, mock, test } from "bun:test";
import { EmploymentStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { type OpenEmploymentPatch, updateLockedEmployment } from "../employment-lifecycle";

const employment = {
  id: 5,
  userId: 7,
  isDelete: false,
  status: EmploymentStatus.Enable,
  startTime: "2026-01-01",
  endTime: null,
};

test("moving an enabled employment to pending records both changed sources when assignments are paused", async () => {
  const updateEmploymentRecord = mock(async (id: number, _patch: OpenEmploymentPatch) => ({ id }));
  const result = await updateLockedEmployment(
    { updateEmploymentRecord },
    { employment, status: EmploymentStatus.Pending, pauseSelectedAssignments: async () => true },
  );

  expect(updateEmploymentRecord).toHaveBeenCalledWith(5, { status: EmploymentStatus.Pending });
  expect(result.documentChanges).toEqual([
    { kind: "employment", userId: 7 },
    { kind: "organization-responsibility-assignment", userId: 7 },
  ]);
});

test("a pause without a locked assignment selection fails before updating the employment", async () => {
  const updateEmploymentRecord = mock(async (id: number) => ({ id }));
  const error = await captureRejection(
    updateLockedEmployment({ updateEmploymentRecord }, { employment, status: EmploymentStatus.Pause }),
  );

  expect(error).toMatchObject({ message: "Employment pause requires a locked Assignment selection" });
  expect(updateEmploymentRecord).not.toHaveBeenCalled();
});

test("an unchanged employment produces no writes or document changes", async () => {
  const updateEmploymentRecord = mock(async (id: number) => ({ id }));
  const unchanged = await updateLockedEmployment(
    { updateEmploymentRecord },
    { employment, status: EmploymentStatus.Enable },
  );

  expect(unchanged).toMatchObject({ changed: false, documentChanges: [] });
  expect(updateEmploymentRecord).not.toHaveBeenCalled();
});
