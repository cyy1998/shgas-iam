import { expect, test } from "bun:test";
import {
  EmploymentNotEditableError,
  EmploymentNotFoundError,
} from "@backend/surfaces/admin/services/employment/contracts";
import { employmentRecord } from "@backend/surfaces/admin/testing/employment";
import { createImmediateUnitOfWork, unexpectedTestCall } from "@backend/surfaces/admin/testing/fakes";
import { EmploymentStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { createManagePrimaryEmploymentUseCase } from "../manage-primary-employment.use-case";

const ended = { ...employmentRecord, status: EmploymentStatus.Disable, endTime: "2026-02-01" };
test.each([
  { name: "Set for an Ended Employment", command: "set", locked: [ended], expectedError: EmploymentNotEditableError },
  {
    name: "Clear for an Ended Employment",
    command: "clear",
    locked: [ended],
    expectedError: EmploymentNotEditableError,
  },
  { name: "a legacy tombstone", command: "set", missing: true, expectedError: EmploymentNotFoundError },
  {
    name: "a target that disappeared during locking",
    command: "set",
    locked: [],
    expectedError: EmploymentNotFoundError,
  },
] as const)("rejects $name before writing the Primary flag", async (example) => {
  const useCase = createManagePrimaryEmploymentUseCase({
    uow: createImmediateUnitOfWork({
      employmentStore: {
        getEmploymentLifecycleContextById: async () =>
          "missing" in example ? null : { employment: employmentRecord, organization: null, position: null },
        getOpenPrimaryEmploymentIdsByUserId: async () => [],
        lockEmploymentsByIds: async () => [...(example.locked ?? [])],
        updateEmploymentRecord: unexpectedTestCall,
      },
      auditLogWriter: { recordAuditLog: unexpectedTestCall },
      userDocumentInvalidation: { recordChanges: unexpectedTestCall },
    }),
  });
  const failure = await captureRejection(useCase.execute({ command: example.command, employmentId: 4 }));
  expect(failure).toBeInstanceOf(example.expectedError);
});
