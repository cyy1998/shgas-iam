import {
  assertSessionObservation,
  type ClientSessionObservation,
  type UserSessionObservation,
} from "@backend/identity/session-kernel/core";
import { z } from "zod";
import { SubjectAccessDisabledError } from "./errors";

const permissionBrand = Symbol("SubjectAccessPermission");
const operations = new WeakMap<object, () => void>();
const SubjectIdentifierSchema = z.uuid();

export type SubjectAccessRecord =
  | { kind: "absent" }
  | { kind: "present"; userId: number; enabled: boolean; accessVersion: number };
export interface SubjectAccessReadPort {
  read(subjectIdentifier: string): Promise<SubjectAccessRecord>;
}
export interface SubjectAccessPermission {
  readonly [permissionBrand]: true;
}

export class SubjectAccessPermissionRequiredError extends Error {
  constructor() {
    super("An active Subject Access operation and matching permission are required");
    this.name = "SubjectAccessPermissionRequiredError";
  }
}

export class SubjectAccessOperationDeniedError extends SubjectAccessDisabledError {
  constructor(readonly reason: "user_disabled" | "session_generation_stale" | "identity_mismatch") {
    super();
    this.name = "SubjectAccessOperationDeniedError";
  }
}

export function createSubjectAccessOperations({ store }: { store: SubjectAccessReadPort }) {
  function createOperation() {
    let closed = false;
    let subject: string | undefined;
    let pending: Promise<SubjectAccessRecord> | undefined;
    const permission: SubjectAccessPermission = Object.freeze<SubjectAccessPermission>({ [permissionBrand]: true });
    let granted = false;

    function assertOpen() {
      if (closed) throw new SubjectAccessPermissionRequiredError();
    }

    function assertIdentity(subjectIdentifier: string) {
      if (subjectIdentifier !== subject) throw new SubjectAccessOperationDeniedError("identity_mismatch");
    }

    async function readEnabled(subjectIdentifier: string) {
      assertOpen();
      if (subject !== undefined) assertIdentity(subjectIdentifier);
      if (!pending) {
        if (!SubjectIdentifierSchema.safeParse(subjectIdentifier).success)
          throw new SubjectAccessOperationDeniedError("identity_mismatch");
        subject = subjectIdentifier;
        pending = store.read(subjectIdentifier);
      }

      const record = await pending;
      assertOpen();
      if (record.kind !== "present" || !record.enabled) throw new SubjectAccessOperationDeniedError("user_disabled");
      return record;
    }

    const operation = Object.freeze({
      async acquireForLogin(subjectIdentifier: string) {
        const record = await readEnabled(subjectIdentifier);
        assertOpen();
        granted = true;
        return { userId: record.userId, accessVersion: record.accessVersion };
      },
      async acquireForSession(observation: UserSessionObservation | ClientSessionObservation) {
        assertOpen();
        assertSessionObservation(operation, observation);
        const { subjectIdentifier } = observation.userSession;
        if (subject !== undefined) assertIdentity(subjectIdentifier);
        subject = subjectIdentifier;
        granted = true;
        return permission;
      },
      requirePermission(subjectIdentifier: string): SubjectAccessPermission {
        assertOpen();
        if (!granted) throw new SubjectAccessPermissionRequiredError();
        assertIdentity(subjectIdentifier);
        return permission;
      },
      close() {
        closed = true;
      },
    });
    operations.set(operation, assertOpen);
    return operation;
  }

  async function run<T>(callback: (operation: SubjectAccessOperation) => Promise<T>): Promise<T> {
    const operation = createOperation();
    try {
      return await callback(operation);
    } finally {
      operation.close();
    }
  }

  return { createOperation, run };
}

export type SubjectAccessOperation = ReturnType<ReturnType<typeof createSubjectAccessOperations>["createOperation"]>;

export function requireSubjectAccessOperation(operation: SubjectAccessOperation | undefined): SubjectAccessOperation {
  const assertOpen = operation && operations.get(operation);
  if (!assertOpen) throw new SubjectAccessPermissionRequiredError();
  assertOpen();
  return operation;
}
