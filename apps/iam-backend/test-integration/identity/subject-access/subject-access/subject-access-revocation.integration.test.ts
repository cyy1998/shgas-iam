import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSessionRedisTestScope } from "@backend/identity/session-kernel/testing";
import type { SubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessOperations, requireSubjectAccessOperation } from "@backend/identity/subject-access";
import { createSubjectAccessSessionRevocation } from "@backend/identity/subject-access/session-kernel";
import { createExclusiveRedisTestHarness } from "@iam/test-support/external-test-resources";

let harness: ReturnType<typeof createExclusiveRedisTestHarness>;
beforeAll(() => {
  harness = createExclusiveRedisTestHarness();
});
afterEach(async () => {
  await harness?.reset(true);
});
afterAll(async () => {
  await harness?.close();
});

async function fixture() {
  const scope = await createSessionRedisTestScope(harness.url, {}, harness.registerStopExecutor);
  const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
  const subject = randomUUID();
  let operations: ReturnType<typeof createSubjectAccessOperations>;
  const revocation = createSubjectAccessSessionRevocation(kernel, {
    run: (callback) => operations.run(callback),
  });
  operations = createSubjectAccessOperations({
    store: { read: async () => ({ kind: "present", enabled: true, accessVersion: 1 }) },
  });
  async function create() {
    return await operations.run(async (operation) => {
      const subjectContext = await operation.acquireForLogin(subject);
      const root = await kernel.forOperation(operation).createUserSession({
        subjectIdentifier: subject,
        subjectContext,
        amr: ["pwd"],
      });
      const child = await kernel
        .forOperation(operation)
        .openClientSession(root.observation, { clientId: "iam", protocol: "oidc" });
      if (child.status !== "created" && child.status !== "reused") throw new Error("Child fixture failed");
      return { bearer: root.bearer, root: root.observation.userSession, child: child.value.clientSession };
    });
  }
  async function status(bearer: string) {
    return await operations.run(
      async (operation) => (await kernel.forOperation(operation).resolveUserSession(bearer)).status,
    );
  }
  return {
    scope,
    kernel,
    subject,
    operations,
    revocation,
    create,
    status,
  };
}

test("unified self revocation preserves the current root but terminates its children and other roots", async () => {
  const f = await fixture();
  const current = await f.create();
  const other = await f.create();
  const result = await f.revocation.revokeUserSessions({ subjectId: f.subject }, "admin_revoke", {
    exceptPrincipalSessionId: current.root.userSessionId,
  });
  expect(result).toMatchObject({ userSessionsTerminated: 1, clientSessionsTerminated: 2, unfinished: [] });
  expect(result.results.filter((item) => item.status === "excluded")).toHaveLength(1);
  const currentStatus = await f.status(current.bearer);
  const otherStatus = await f.status(other.bearer);
  expect([currentStatus, otherStatus]).toEqual(["resolved", "terminated"]);
  const child = await f.operations.run(
    async (operation) =>
      await f.kernel.forOperation(operation).resolveClientSessionForUse({
        userSessionId: current.root.userSessionId,
        clientSessionId: current.child.clientSessionId,
        clientId: "iam",
      }),
  );
  expect(child.status).toBe("terminated");
});
