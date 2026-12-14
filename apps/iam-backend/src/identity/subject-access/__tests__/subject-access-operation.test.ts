import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { SubjectAccessDisabledError, SubjectAccessUnavailableError } from "../errors";
import type { SubjectAccessRecord } from "../operation";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  SubjectAccessPermissionRequiredError,
} from "../operation";

const subjectIdentifier = "10000000-0000-4000-8000-000000000001";
const principalSessionId = "10000000-0000-4000-8000-000000000002";

function fixture() {
  let record: SubjectAccessRecord = { kind: "present" as const, userId: 1, enabled: true, accessVersion: 1 };
  const read = mock(async (_subject: string) => record);
  const operations = createSubjectAccessOperations({ store: { read } });
  return {
    read,
    operations,
    setRecord(value: SubjectAccessRecord) {
      record = value;
    },
  };
}

test("shares a read and grants access only within the operation and for its subject", async () => {
  const { read, operations } = fixture();
  const operation = operations.createOperation();
  expect(() => operation.requirePermission(subjectIdentifier)).toThrow(SubjectAccessPermissionRequiredError);
  const [login, again] = await Promise.all([
    operation.acquireForLogin(subjectIdentifier),
    operation.acquireForLogin(subjectIdentifier),
  ]);
  expect(again).toEqual(login);
  expect(login).toEqual({ userId: 1, accessVersion: 1 });
  operation.requirePermission(subjectIdentifier);
  expect(() => operation.requirePermission(principalSessionId)).toThrow(SubjectAccessDisabledError);
  expect(read).toHaveBeenCalledTimes(1);
  operation.close();
});

test("denies disabled or absent subjects and keeps pre-disable sessions invalid after re-enable", async () => {
  const { operations, setRecord } = fixture();
  for (const record of [
    { kind: "absent" as const },
    { kind: "present" as const, userId: 1, enabled: false, accessVersion: 2 },
  ]) {
    setRecord(record);
    expect(await captureRejection(operations.run((op) => op.acquireForLogin(subjectIdentifier)))).toBeInstanceOf(
      SubjectAccessDisabledError,
    );
  }
  setRecord({ kind: "present", userId: 1, enabled: true, accessVersion: 2 });
  expect(await operations.run((op) => op.acquireForLogin(subjectIdentifier))).toEqual({ userId: 1, accessVersion: 2 });
});
test("checks the operation lifetime before and after an asynchronous access read", async () => {
  const { read, operations } = fixture();
  const closed = operations.createOperation();
  closed.close();
  expect(await captureRejection(closed.acquireForLogin(subjectIdentifier))).toBeInstanceOf(
    SubjectAccessPermissionRequiredError,
  );
  expect(read).not.toHaveBeenCalled();

  const { promise, resolve } = Promise.withResolvers<SubjectAccessRecord>();
  read.mockImplementation(() => promise);
  const operation = operations.createOperation();
  const pending = captureRejection(operation.acquireForLogin(subjectIdentifier));
  operation.close();
  resolve({ kind: "present" as const, userId: 1, enabled: true, accessVersion: 1 });
  expect(await pending).toBeInstanceOf(SubjectAccessPermissionRequiredError);
  expect(() => requireSubjectAccessOperation(operation)).toThrow(SubjectAccessPermissionRequiredError);
});

test("propagates the PostgreSQL availability error without granting permission", async () => {
  const { read, operations } = fixture();
  const unavailable = new SubjectAccessUnavailableError();
  read.mockRejectedValue(unavailable);
  await operations.run(async (operation) => {
    expect(await captureRejection(operation.acquireForLogin(subjectIdentifier))).toBe(unavailable);
    expect(() => operation.requirePermission(subjectIdentifier)).toThrow(SubjectAccessPermissionRequiredError);
  });
});
