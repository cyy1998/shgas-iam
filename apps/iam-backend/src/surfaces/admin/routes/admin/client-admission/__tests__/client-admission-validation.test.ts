import { expect, test } from "bun:test";
import { createClientAdmissionTestFixture, filter } from "@backend/directory/client/__tests__/client-admission-fixture";
import { UserDocumentFilterSchema } from "@backend/documents/core/user/query";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";

test.each([
  { and: [] },
  { field: "password", op: "eq", value: "synthetic" },
  { field: "userType", op: "eq", value: 1 },
  { field: "userType", op: "eq", value: "other" },
  { field: "userType", op: "containsAny", value: [UserType.Formal] },
  { and: Array.from({ length: 17 }, () => filter) },
  Array.from({ length: 9 }).reduce<unknown>((child) => ({ not: child }), filter),
])("rejects invalid or over-budget conditions before reading or writing (%j)", async (condition) => {
  const { service, getAdmission, lockClientAdmission, recordAuditLog } = createClientAdmissionTestFixture(
    null,
    (input) => {
      const parsed = UserDocumentFilterSchema.safeParse(input);
      return parsed.success ? parsed.data : undefined;
    },
  );
  expect(() => service.save("expense", condition)).toThrow(BadRequestError);
  expect(await captureRejection(service.preview("expense", 1, condition))).toBeInstanceOf(BadRequestError);
  expect(getAdmission).not.toHaveBeenCalled();
  expect(lockClientAdmission).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
});
