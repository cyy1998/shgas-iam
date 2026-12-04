import { randomUUID } from "node:crypto";
import { readAdminApiEnv } from "@admin-api/env";
import { createHrAdministrationScopeResolver } from "@admin-api/services/admin-authorization/hr-administration-scope.resolver";
import { createRoleAssignmentResolver } from "@iam/assignment-resolution/role-assignment";
import { EmploymentStatus, RoleAssignmentTargetType } from "@iam/contracts";
import type { DbClient } from "@iam/db";
import { useDrizzlePostgresTestHarness } from "@iam/db/testing";
import { seedClient, seedEmployment, seedPosition, seedRole, seedRoleAssignment, seedUser } from "@iam/db/testing/seed";
import { createSessionKernel } from "@iam/session-kernel";
import {
  createSubjectAccessBarrier,
  createSubjectAccessOperations,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@iam/subject-access";
import { createRedisSubjectAccessStore, createSubjectAccessBootstrap } from "@iam/subject-access/redis";
import { createSubjectAccessSessionRevocation } from "@iam/subject-access/session-kernel";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";

export function createTestHrScopeResolver(db: DbClient) {
  return createHrAdministrationScopeResolver({ db, roleAssignmentResolver: createRoleAssignmentResolver(db) });
}

export async function grantAdminRole(
  db: DbClient,
  userId: number,
  orgId: number,
  roleCode: "iam:admin" | "iam:hr-admin",
) {
  const client =
    (await db.query.clients.findFirst({ where: { clientCode: "iam-admin" } })) ??
    (await seedClient(db, { clientCode: "iam-admin" }));
  const role =
    (await db.query.roles.findFirst({ where: { clientId: client.id, roleCode } })) ??
    (await seedRole(db, { clientId: client.id, roleCode }));
  const position = await seedPosition(db);
  const employment = await seedEmployment(db, { userId, orgId, posId: position.id, status: EmploymentStatus.Enable });
  await seedRoleAssignment(db, {
    roleId: role.id,
    targetId: employment.id,
    targetType: RoleAssignmentTargetType.Employment,
  });
  return employment;
}

export const hrFixtureUsernamePrefix = "scope-fixture-";

export async function seedHrActor(db: DbClient, orgIds: readonly number[]) {
  const user = await seedUser(db, { username: `${hrFixtureUsernamePrefix}${randomUUID()}` });
  for (const id of orgIds) await grantAdminRole(db, user.id, id, "iam:hr-admin");
  return { userId: user.id, username: user.username, roles: ["iam:hr-admin"] };
}

export function useFullStackAdminHarness() {
  const getPostgres = useDrizzlePostgresTestHarness();
  const getRedis = useExclusiveRedisTestHarness();

  return async () => {
    const pg = getPostgres();
    const redisHarness = getRedis();
    const {
      clients: { redis },
    } = await redisHarness.openScope("admin-api", ["redis"]);
    const overrides = {
      IAM_ADMIN_API_DATABASE_URL: pg.databaseUrl,
      IAM_ADMIN_API_REDIS_URL: redisHarness.url,
      IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: `iam:test:admin-api:${randomUUID()}:`,
      IAM_ADMIN_API_ADMIN_CLIENT_CODES: "iam-admin",
      IAM_ADMIN_API_LOG_LEVEL: "silent",
    };
    const env = readAdminApiEnv({ ...process.env, ...overrides });
    const previous = new Map(Object.keys(overrides).map((key) => [key, process.env[key]]));
    Object.assign(process.env, overrides);
    const { default: app, closeAdminApi } = await (async () => {
      try {
        return await import("@admin-api/app");
      } finally {
        for (const [key, value] of previous) {
          if (value === undefined) delete process.env[key];
          else process.env[key] = value;
        }
      }
    })();
    redisHarness.registerStopExecutor(closeAdminApi);

    const random = { uuid: randomUUID };
    const clock = { nowDate: () => new Date() };
    const bootstrap = createSubjectAccessBootstrap({ redis, random });
    const barrier = createSubjectAccessBarrier({ clock, random, store: createRedisSubjectAccessStore({ redis }) });
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis,
      ...env.sessionKernel,
      assertOperationActive: requireSubjectAccessOperation,
    });
    const operations = createSubjectAccessOperations({
      barrier,
      revocation: createSubjectAccessSessionRevocation(kernel, { run: (callback) => operations.run(callback) }),
    });
    async function signIn(user: Awaited<ReturnType<typeof seedUser>>) {
      const subjectIdentifier = user.subjectIdentifier;
      await bootstrap.seedMany([{ subjectIdentifier, state: "enabled" }], clock.nowDate());
      const { bearer } = await operations.run(async (operation) => {
        const permission = await operation.acquireForAuthentication(subjectIdentifier);
        return await kernel.forOperation(operation).createUserSession({
          subjectIdentifier,
          subjectContext: operation.getSubjectContext(permission),
          amr: ["pwd"],
        });
      });
      return { Client: "iam-admin", Cookie: `global_session=${bearer}` };
    }

    return { app, db: pg.db, signIn };
  };
}
