import { expect, mock, test } from "bun:test";
import { captureRejection } from "@iam/test-support/assertions";
import { SubjectAccessDisabledError, SubjectAccessUnavailableError } from "../errors";
import { createLoginCheck, type SubjectAccessRecord } from "../login";

const subjectIdentifier = "10000000-0000-4000-8000-000000000001";

test("login requires an enabled account and returns its current access version", async () => {
  let record: SubjectAccessRecord = { kind: "absent" };
  const read = mock(async () => record);
  const checkLogin = createLoginCheck({ read });
  expect(await captureRejection(checkLogin("invalid"))).toBeInstanceOf(SubjectAccessDisabledError);
  expect(read).not.toHaveBeenCalled();
  expect(await captureRejection(checkLogin(subjectIdentifier))).toBeInstanceOf(SubjectAccessDisabledError);
  record = { kind: "present", userId: 1, enabled: false, accessVersion: 2 };
  expect(await captureRejection(checkLogin(subjectIdentifier))).toBeInstanceOf(SubjectAccessDisabledError);
  record = { ...record, enabled: true };
  expect(await checkLogin(subjectIdentifier)).toEqual({ userId: 1, subjectIdentifier, accessVersion: 2 });
});

test("login distinguishes a failed account lookup from a denied account", async () => {
  const unavailable = new SubjectAccessUnavailableError();
  const checkLogin = createLoginCheck({
    read: async () => {
      throw unavailable;
    },
  });
  expect(await captureRejection(checkLogin(subjectIdentifier))).toBe(unavailable);
});
