import { expect, mock, test } from "bun:test";
import { createSessionKernel, type SessionKernel, type UserSession } from "@backend/identity/session-kernel";
import { createSubjectAccessOperations, type SubjectAccessOperation } from "../../operation";
import { encodeSubjectAccessContext } from "../../subject-context";
import { createSubjectAccessSessionRevocation } from "../session-kernel.adapter";

const subjectIdentifier = "00000000-0000-4000-8000-000000000001";
const rootId = "20000000-0000-4000-8000-000000000001";
const laterRootId = "20000000-0000-4000-8000-000000000002";

type Kernel = SessionKernel<SubjectAccessOperation>;
type ScopedKernel = ReturnType<Kernel["forOperation"]>;
type CaptureSessions = ScopedKernel["captureSessions"];

function rootPage(...ids: string[]): Awaited<ReturnType<CaptureSessions>> {
  const records = ids.map(
    (userSessionId): UserSession => ({
      version: 1,
      kind: "userSession",
      userSessionId,
      instance: userSessionId,
      subjectIdentifier,
      subjectContext: "fixture-context",
      authTime: 1,
      createdAt: 1,
      expiresAt: 2,
      state: "active",
      amr: ["pwd"],
    }),
  );
  return {
    records,
    targets: records.map(({ kind, userSessionId, instance }) => ({
      kind,
      id: userSessionId,
      instance,
      userSessionId,
      subjectIdentifier,
    })),
    nextOffset: null,
  };
}

function fixture(capturePage: CaptureSessions) {
  const kernel = createSessionKernel<SubjectAccessOperation>({
    redis: {
      eval: async () => {
        throw new Error("Unexpected session storage request");
      },
    },
    readSessionTtls: async () => ({ userSessionTtlSeconds: 60, clientSessionTtlSeconds: 60 }),
    assertOperationActive: () => {},
  });
  const captureSessions = mock(capturePage);
  const executeCapturedSessions = mock<ScopedKernel["executeCapturedSessions"]>(async ({ targets }) => ({
    userSessionsTerminated: targets.filter((target) => target.kind === "userSession").length,
    clientSessionsTerminated: targets.filter((target) => target.kind === "clientSession").length,
    results: [],
    unfinished: [],
  }));
  const pagingKernel: Kernel = {
    forOperation: (operation) => ({ ...kernel.forOperation(operation), captureSessions, executeCapturedSessions }),
  };
  let operations: ReturnType<typeof createSubjectAccessOperations>;
  const revocation = createSubjectAccessSessionRevocation(pagingKernel, {
    run: (callback) => operations.run(callback),
  });
  operations = createSubjectAccessOperations({
    store: { read: async () => ({ kind: "present", enabled: true, accessVersion: 1 }) },
  });
  return {
    revoke: () => revocation.revokeForPasswordReset(subjectIdentifier),
    revokeUser: revocation.revokeUserSessions,
    execute: revocation.executeCapturedSessions,
    captureSessions,
    executeCapturedSessions,
  };
}

test.each(["root", "child"] as const)("stops %s capture before reading beyond 10,000 entries", async (overflow) => {
  const { revoke, captureSessions, executeCapturedSessions } = fixture(async ({ scope, offset = 0, limit = 1_000 }) => {
    if (overflow === "child" && "subjectIdentifier" in scope) return rootPage(rootId);
    return { records: [], targets: [], nextOffset: offset < 10_000 ? offset + limit : null };
  });

  expect(await revoke()).toEqual({ status: "capture_failed" });
  expect(captureSessions.mock.calls).toHaveLength(overflow === "root" ? 10 : 11);
  expect(captureSessions).toHaveBeenLastCalledWith({
    scope: overflow === "root" ? { subjectIdentifier } : { userSessionId: rootId },
    offset: 9_000,
    limit: 1_000,
  });
  expect(executeCapturedSessions).not.toHaveBeenCalled();
});

test.each([
  { children: 9_998, expected: "completed" },
  { children: 9_999, expected: "capture_failed" },
] as const)(
  "applies the 10,000 target budget to roots plus all captured children ($children children)",
  async ({ children, expected }) => {
    const { revoke, captureSessions, executeCapturedSessions } = fixture(
      async ({ scope, offset = 0, limit = 1_000 }) => {
        if ("subjectIdentifier" in scope) return rootPage(rootId, laterRootId);
        if (!("userSessionId" in scope) || scope.userSessionId !== rootId) return rootPage();

        const count = Math.min(limit, children - offset);
        const targets = Array.from({ length: count }, (_, index) => ({
          kind: "clientSession" as const,
          id: `30000000-0000-4000-8000-${String(offset + index).padStart(12, "0")}`,
          instance: rootId,
          userSessionId: rootId,
          subjectIdentifier,
        }));
        return { records: [], targets, nextOffset: offset + count < children ? offset + count : null };
      },
    );

    const result = await revoke();
    expect(result.status).toBe(expected);
    if (result.status === "completed") {
      expect(result.batch).toMatchObject({ userSessionsTerminated: 2, clientSessionsTerminated: children });
      expect(executeCapturedSessions).toHaveBeenCalledTimes(10);
    } else {
      expect(captureSessions).not.toHaveBeenCalledWith({
        scope: { userSessionId: laterRootId },
        offset: 0,
        limit: 1_000,
      });
      expect(executeCapturedSessions).not.toHaveBeenCalled();
    }
  },
);

function capturedRoots(count: number) {
  return rootPage(
    ...Array.from({ length: count }, (_, index) => `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`),
  ).targets;
}

test("deduplicates captured sessions before applying the 10,000 target budget", async () => {
  const { execute, executeCapturedSessions } = fixture(async () => rootPage());
  const targets = capturedRoots(10_000);

  const result = await execute([...targets, ...targets], laterRootId);

  expect(result.userSessionsTerminated).toBe(10_000);
  expect(executeCapturedSessions.mock.calls.flatMap(([input]) => input.targets)).toEqual(targets);
  expect(executeCapturedSessions).toHaveBeenCalledTimes(10);
  expect(executeCapturedSessions.mock.calls.every(([input]) => input.excludeUserSessionId === laterRootId)).toBe(true);
});

test("rejects more than 10,000 distinct captured sessions before any execution", async () => {
  const { execute, executeCapturedSessions } = fixture(async () => rootPage());

  const error = await execute(capturedRoots(10_001)).catch((failure: unknown) => failure);

  expect(error).toEqual(new Error("Session capture exceeds the request budget"));
  expect(executeCapturedSessions).not.toHaveBeenCalled();
});

test("onlyBeforeAccessVersion revokes older and legacy sessions while sparing newer re-enabled sessions", async () => {
  const legacyRootId = "20000000-0000-4000-8000-000000000003";
  const page = rootPage(rootId, laterRootId, legacyRootId);
  page.records[0] = {
    ...(page.records[0] as UserSession),
    subjectContext: encodeSubjectAccessContext({ version: 1, subjectIdentifier, accessVersion: 1 }),
  };
  page.records[1] = {
    ...(page.records[1] as UserSession),
    subjectContext: encodeSubjectAccessContext({ version: 1, subjectIdentifier, accessVersion: 2 }),
  };
  const { revokeUser, captureSessions, executeCapturedSessions } = fixture(async ({ scope }) => {
    if ("subjectIdentifier" in scope) return page;
    return rootPage();
  });

  const summary = await revokeUser({ subjectId: subjectIdentifier }, "user_disabled", { onlyBeforeAccessVersion: 2 });

  expect(summary.userSessionsTerminated).toBe(2);
  expect(executeCapturedSessions.mock.calls.flatMap(([input]) => input.targets.map((target) => target.id))).toEqual([
    rootId,
    legacyRootId,
  ]);
  expect(captureSessions).not.toHaveBeenCalledWith({
    scope: { userSessionId: laterRootId },
    offset: 0,
    limit: 1_000,
  });
});
