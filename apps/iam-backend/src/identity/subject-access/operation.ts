import { z } from "zod";
import { SubjectAccessDisabledError } from "./errors";
import type { SubjectAccessRecord, SubjectAccessStore } from "./internal/store-core";
import { encodeSubjectAccessContext, parseSubjectAccessContext } from "./subject-context";

const permissionBrand = Symbol("SubjectAccessPermission");
const operations = new WeakMap<object, () => void>();
const SubjectIdentifierSchema = z.uuid();

export type SubjectAccessReadPort = Pick<SubjectAccessStore, "read">;

interface SubjectAccessRevocationTarget {
  kind: "userSession" | "clientSession";
  id: string;
  instance: string;
  userSessionId: string;
  subjectIdentifier: string;
  clientId?: string;
}

interface SubjectAccessRevocationResult {
  target: SubjectAccessRevocationTarget;
  status: "terminated" | "already_terminated" | "missing" | "expired" | "excluded" | "replaced" | "failed" | "unknown";
}

/** Only confirmed terminations count. Unfinished targets retain their original instance identity. */
export interface SubjectAccessRevocationSummary {
  userSessionsTerminated: number;
  clientSessionsTerminated: number;
  results: SubjectAccessRevocationResult[];
  unfinished: SubjectAccessRevocationTarget[];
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

export interface SubjectAccessSessionTarget {
  readonly subjectIdentifier: string;
  readonly subjectContext: unknown;
  readonly principalSessionId: string;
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
      if (!pending) {
        if (!SubjectIdentifierSchema.safeParse(subjectIdentifier).success)
          throw new SubjectAccessOperationDeniedError("identity_mismatch");
        subject = subjectIdentifier;
        pending = store.read(subjectIdentifier);
      } else {
        assertIdentity(subjectIdentifier);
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
        return encodeSubjectAccessContext({ version: 1, subjectIdentifier, accessVersion: record.accessVersion });
      },
      async acquireForSession({ subjectIdentifier, subjectContext }: SubjectAccessSessionTarget) {
        assertOpen();
        const expected = parseSubjectAccessContext(subjectContext);
        if (expected.subjectIdentifier !== subjectIdentifier)
          throw new SubjectAccessOperationDeniedError("identity_mismatch");

        const record = await readEnabled(subjectIdentifier);
        assertOpen();
        if (record.accessVersion !== expected.accessVersion)
          throw new SubjectAccessOperationDeniedError("session_generation_stale");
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
