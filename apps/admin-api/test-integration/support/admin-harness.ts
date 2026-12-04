import { mock } from "bun:test";
import { randomUUID } from "node:crypto";
import { type CreateAdminApiUnitOfWorkOptions, createAdminApiUnitOfWork } from "@admin-api/composition/tx";
import { readAdminApiEnv } from "@admin-api/env";
import { createAdminAuthorizationPolicy } from "@admin-api/services/admin-authorization/admin-authorization.policy";
import { createHrAdministrationScopeResolver } from "@admin-api/services/admin-authorization/hr-administration-scope.resolver";
import { createRoleAssignmentResolver } from "@iam/assignment-resolution/role-assignment";
import { EmploymentStatus, RoleAssignmentTargetType } from "@iam/contracts-core";
import type { DbClient, DbTransaction } from "@iam/db";
import { employments } from "@iam/db/schema";
import { roleAssignments } from "@iam/db/schema/role-assignments";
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
import type { Hono } from "hono";
import { createUserDocumentSourceConsumer } from "./user-document-workflow";

export function requestAdminJson(
  app: Pick<Hono, "request">,
  path: string,
  body: unknown,
  { method = "POST", headers }: Pick<RequestInit, "method" | "headers"> = {},
) {
  const requestHeaders = new Headers(headers);
  requestHeaders.set("content-type", "application/json");
  return app.request(path, { method, headers: requestHeaders, body: JSON.stringify(body) });
}

export function createDocumentCommandUnitOfWork({
  sourceDb,
  db = sourceDb,
  clock,
  enqueueRebuildJobs,
  warn = mock(() => undefined),
  organizationDocumentJobProducer = { enqueueOutboxEntries: async () => ({ enqueued: 0 }) },
}: Pick<CreateAdminApiUnitOfWorkOptions, "clock"> &
  Partial<Pick<CreateAdminApiUnitOfWorkOptions, "db" | "organizationDocumentJobProducer">> & {
    sourceDb: Parameters<typeof createUserDocumentSourceConsumer>[0];
    enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1];
    warn?: CreateAdminApiUnitOfWorkOptions["logger"]["warn"];
  }) {
  return createAdminApiUnitOfWork({
    db,
    clock,
    logger: { error: mock(() => undefined), warn },
    organizationDocumentJobProducer,
    userDocumentJobProducer: createUserDocumentSourceConsumer(sourceDb, enqueueRebuildJobs, clock),
  });
}

export function failAfter<Args extends unknown[], Result>(
  write: (...args: Args) => Promise<Result>,
  failure: Error,
  matches: (...args: Args) => boolean = () => true,
) {
  return async (...args: Args): Promise<Result> => {
    const result = await write(...args);
    if (matches(...args)) throw failure;
    return result;
  };
}

export async function runInRollback(db: DbClient, readCorruptedFacts: (tx: DbTransaction) => Promise<void>) {
  const rollback = new Error("roll back test data");
  try {
    await db.transaction(async (tx) => {
      await readCorruptedFacts(tx);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

export function createTestHrScopeResolver(db: DbClient) {
  return createHrAdministrationScopeResolver({ db, roleAssignmentResolver: createRoleAssignmentResolver(db) });
}

export function createTestAdminPolicy(db: DbClient) {
  return createAdminAuthorizationPolicy({
    logger: { warn: mock() },
    hrAdministrationScopeResolver: createTestHrScopeResolver(db),
  });
}

async function findOrSeedAdminRole(db: DbClient, roleCode: "iam:admin" | "iam:hr-admin") {
  const client =
    (await db.query.clients.findFirst({ where: { clientCode: "iam-admin" } })) ??
    (await seedClient(db, { clientCode: "iam-admin" }));
  return (
    (await db.query.roles.findFirst({ where: { clientId: client.id, roleCode } })) ??
    (await seedRole(db, { clientId: client.id, roleCode }))
  );
}

export async function grantAdminRole(
  db: DbClient,
  userId: number,
  orgId: number,
  roleCode: "iam:admin" | "iam:hr-admin",
) {
  const position = await seedPosition(db);
  const employment = await seedEmployment(db, { userId, orgId, posId: position.id, status: EmploymentStatus.Enable });
  await grantAdminRoleToEmployment(db, employment.id, roleCode);
  return employment;
}

export async function grantAdminRoleToEmployment(
  db: DbClient,
  employmentId: number,
  roleCode: "iam:admin" | "iam:hr-admin",
) {
  const role = await findOrSeedAdminRole(db, roleCode);
  await seedRoleAssignment(db, {
    roleId: role.id,
    targetId: employmentId,
    targetType: RoleAssignmentTargetType.Employment,
  });
}

export const hrFixtureUsernamePrefix = "scope-fixture-";

export async function seedHrActor(db: DbClient, orgIds: readonly number[]) {
  const user = await seedUser(db, { username: `${hrFixtureUsernamePrefix}${randomUUID()}` });
  if (orgIds.length > 0) {
    const role = await findOrSeedAdminRole(db, "iam:hr-admin");
    const position = await seedPosition(db);
    const carriers = await db
      .insert(employments)
      .values(
        [...new Set(orgIds)].map((orgId) => ({
          userId: user.id,
          orgId,
          posId: position.id,
          status: EmploymentStatus.Enable,
        })),
      )
      .returning({ id: employments.id });
    await db
      .insert(roleAssignments)
      .values(
        carriers.map(({ id }) => ({ roleId: role.id, targetId: id, targetType: RoleAssignmentTargetType.Employment })),
      );
  }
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
