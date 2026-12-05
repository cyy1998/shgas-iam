import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { createSessionRedisTestScope } from "@backend/identity/session-kernel/testing";
import {
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import { users } from "@backend/platform/db/schema/public";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import { seedUser } from "@backend/platform/db/testing/seed";
import { UserStatus } from "@iam/contracts-core";
import { captureRejection } from "@iam/test-support/assertions";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { eq, sql } from "drizzle-orm";

const getPg = useDrizzlePostgresTestHarness();
const getRedis = useExclusiveRedisTestHarness();

test("an in-flight session keeps its permission while subsequent operations check the new access version", async () => {
  const { db } = getPg();
  const redisHarness = getRedis();
  const user = await seedUser(db, { username: randomUUID() });
  const {
    clients: { redis },
  } = await redisHarness.openScope("subject-access", ["redis"]);
  const scope = await createSessionRedisTestScope(redisHarness.url, {}, redisHarness.registerStopExecutor);
  const kernel = scope.createFactoryForOperations<SubjectAccessOperation>(requireSubjectAccessOperation);
  const store = createSubjectAccessStore({ db, redis });
  const { operations } = createSubjectAccessRuntime(kernel, store);
  const { subjectIdentifier } = user;
  const operation = operations.createOperation();
  const subjectContext = await operation.acquireForLogin(subjectIdentifier);
  const root = await kernel
    .forOperation(operation)
    .createUserSession({ subjectIdentifier, subjectContext, amr: ["pwd"] });
  const target = { subjectIdentifier, subjectContext, principalSessionId: root.observation.userSession.userSessionId };
  const ttl = await redis.ttl(`iam:subject-access:v1:${subjectIdentifier}`);
  expect(ttl).toBeGreaterThan(0);
  expect(ttl).toBeLessThanOrEqual(15);

  await db
    .update(users)
    .set({
      status: UserStatus.Disable,
      accessVersion: sql`${users.accessVersion} + 1`,
    })
    .where(eq(users.id, user.id));
  await store.invalidate(subjectIdentifier);
  expect(operation.requirePermission(subjectIdentifier)).toBeDefined();
  expect(await captureRejection(operations.run((current) => current.acquireForSession(target)))).toMatchObject({
    reason: "user_disabled",
  });
  operation.close();

  await db.update(users).set({ status: UserStatus.Enable }).where(eq(users.id, user.id));
  await store.invalidate(subjectIdentifier);
  expect(await captureRejection(operations.run((current) => current.acquireForSession(target)))).toMatchObject({
    reason: "session_generation_stale",
  });
  await operations.run(async (current) => {
    const fresh = await current.acquireForLogin(subjectIdentifier);
    expect(JSON.parse(fresh)).toEqual({ version: 1, subjectIdentifier, accessVersion: 2 });
  });
});
