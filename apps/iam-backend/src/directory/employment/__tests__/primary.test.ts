import { expect, test } from "bun:test";
import {
  createSourceCommandTestUnitOfWork,
  unexpectedTestCall,
} from "@backend/directory/admin/__tests__/source-command-fixture";
import { EmploymentNotEditableError, EmploymentNotFoundError } from "@backend/directory/domain/employment/errors";
import { createManagePrimaryEmploymentUseCase } from "@backend/directory/employment/internal/primary";
import { EmploymentStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { employmentRecord } from "./fixture";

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
  const useCase = createManagePrimaryEmploymentUseCase(
    {
      uow: createSourceCommandTestUnitOfWork(),
      recordUserDocumentChanges: unexpectedTestCall,
    },
    () => ({
      employmentStore: {
        getEmploymentLifecycleContextById: async () =>
          "missing" in example ? null : { employment: employmentRecord, organization: null, position: null },
        getOpenPrimaryEmploymentIdsByUserId: async () => [],
        lockEmploymentsByIds: async () => [...(example.locked ?? [])],
        updateEmploymentRecord: unexpectedTestCall,
      },
      auditLogWriter: { recordAuditLog: unexpectedTestCall },
    }),
  );
  const failure = await captureRejection(useCase.execute({ command: example.command, employmentId: 4 }));
  expect(failure).toBeInstanceOf(example.expectedError);
});
