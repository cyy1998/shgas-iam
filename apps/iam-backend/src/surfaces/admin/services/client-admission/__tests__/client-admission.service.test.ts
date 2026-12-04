import { expect, mock, test } from "bun:test";
import { ClientNotFoundError } from "@backend/directory/domain/client";
import { BadRequestError } from "@backend/platform/runtime/errors";
import { createImmediateUnitOfWork } from "@backend/surfaces/admin/testing/fakes";
import { UserType } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import type { Json } from "drizzle-orm";
import { createClientAdmissionService } from "../client-admission.service";

const filter = { field: "userType", op: "eq", value: UserType.Formal } as const;

function fixture(currentFilter: Json = null) {
  const record = { id: 1, clientCode: "expense", clientName: "Expense", enabled: false, filter: currentFilter };
  const get = mock(async () => record);
  const save = mock(async () => true);
  const setEnabled = mock(async () => true);
  const recordAuditLog = mock(async () => {});
  const evaluate = mock(async () => {
    throw new Error("Published facts unavailable");
  });
  const invalidateClient = mock(async () => {});
  const service = createClientAdmissionService({
    client: { get },
    evaluator: { evaluate },
    users: { findSubjectIdentifier: async () => "fixture-subject" },
    adminClientCodes: ["iam-admin"],
    logger: { error() {} },
    invalidation: { invalidateClient },
    uow: createImmediateUnitOfWork({ client: { lock: get, save, setEnabled }, audit: { recordAuditLog } }),
  });
  return { service, get, save, setEnabled, recordAuditLog, evaluate, invalidateClient };
}

test("conceals management clients without reading their stored policy", async () => {
  const { service, get } = fixture();
  expect(await captureRejection(service.detail("iam-admin"))).toBeInstanceOf(ClientNotFoundError);
  expect(get).not.toHaveBeenCalled();
});

test.each([
  { and: [] },
  { field: "password", op: "eq", value: "synthetic" },
  { field: "userType", op: "eq", value: 1 },
  { field: "userType", op: "eq", value: "other" },
  { field: "userType", op: "containsAny", value: [UserType.Formal] },
  { and: Array.from({ length: 17 }, () => filter) },
  Array.from({ length: 9 }).reduce<unknown>((child) => ({ not: child }), filter),
])("rejects invalid or over-budget conditions before reading or writing (%j)", async (condition) => {
  const { service, get, recordAuditLog } = fixture();
  expect(() => service.save("expense", condition)).toThrow(BadRequestError);
  expect(await captureRejection(service.preview("expense", 1, condition))).toBeInstanceOf(BadRequestError);
  expect(get).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
});

test("refuses to enable invalid stored data without effects", async () => {
  const { service, save, setEnabled, recordAuditLog, invalidateClient } = fixture({ field: "password" });
  expect(await captureRejection(service.setEnabled("expense", true))).toBeInstanceOf(BadRequestError);
  expect(save).not.toHaveBeenCalled();
  expect(setEnabled).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(invalidateClient).not.toHaveBeenCalled();
});

test("preview normalizes unavailable publication without persisting or auditing the expression", async () => {
  const { service, evaluate, save, recordAuditLog, invalidateClient } = fixture();
  expect(await service.preview("expense", 2, filter)).toEqual({ status: "unavailable" });
  expect(evaluate).toHaveBeenCalledWith({ clientCode: "expense", subjectIdentifier: "fixture-subject", filter });
  expect(save).not.toHaveBeenCalled();
  expect(recordAuditLog).not.toHaveBeenCalled();
  expect(invalidateClient).not.toHaveBeenCalled();
});
