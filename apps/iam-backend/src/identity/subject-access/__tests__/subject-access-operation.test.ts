import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { SubjectAccessDisabledError, SubjectAccessUnavailableError } from "../errors";
import {
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  SubjectAccessPermissionRequiredError,
} from "../operation";
import type { SubjectAccessRecord } from "../store";
import { parseSubjectAccessContext } from "../subject-context";

const subjectIdentifier = "10000000-0000-4000-8000-000000000001";
const principalSessionId = "10000000-0000-4000-8000-000000000002";

function fixture() {
  let record: SubjectAccessRecord = { kind: "present", enabled: true, accessVersion: 1 };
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
  const [subjectContext, again] = await Promise.all([
    operation.acquireForLogin(subjectIdentifier),
    operation.acquireForLogin(subjectIdentifier),
  ]);
  expect(again).toBe(subjectContext);
  expect(parseSubjectAccessContext(subjectContext)).toEqual({ version: 1, subjectIdentifier, accessVersion: 1 });
  expect(await operation.acquireForSession({ subjectIdentifier, subjectContext, principalSessionId })).toBe(
    operation.requirePermission(subjectIdentifier),
  );
  expect(() => operation.requirePermission(principalSessionId)).toThrow(SubjectAccessDisabledError);
  expect(read).toHaveBeenCalledTimes(1);
  operation.close();
});

test("denies disabled or absent subjects and keeps pre-disable sessions invalid after re-enable", async () => {
  const { operations, setRecord } = fixture();
  const subjectContext = await operations.run((operation) => operation.acquireForLogin(subjectIdentifier));
  const target = { subjectIdentifier, subjectContext, principalSessionId };
  setRecord({ kind: "absent" });
  expect(
    await captureRejection(operations.run((operation) => operation.acquireForLogin(subjectIdentifier))),
  ).toBeInstanceOf(SubjectAccessDisabledError);
  setRecord({ kind: "present", enabled: false, accessVersion: 2 });
  expect(await captureRejection(operations.run((operation) => operation.acquireForSession(target)))).toMatchObject({
    reason: "user_disabled",
  });
  setRecord({ kind: "present", enabled: true, accessVersion: 2 });
  expect(await captureRejection(operations.run((operation) => operation.acquireForSession(target)))).toMatchObject({
    reason: "session_generation_stale",
  });
  const freshContext = await operations.run((operation) => operation.acquireForLogin(subjectIdentifier));
  await operations.run((operation) => operation.acquireForSession({ ...target, subjectContext: freshContext }));
});

test("denies legacy or mismatched session context without reading the account", async () => {
  const { read, operations } = fixture();
  const legacy = JSON.stringify({ version: 1, subjectIdentifier, transitionId: principalSessionId });
  const mismatched = JSON.stringify({ version: 1, subjectIdentifier: principalSessionId, accessVersion: 1 });
  for (const subjectContext of [legacy, mismatched]) {
    const error = await captureRejection(
      operations.run((operation) =>
        operation.acquireForSession({ subjectIdentifier, subjectContext, principalSessionId }),
      ),
    );
    expect(error).toBeInstanceOf(SubjectAccessDisabledError);
  }
  expect(read).not.toHaveBeenCalled();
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
  resolve({ kind: "present", enabled: true, accessVersion: 1 });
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
