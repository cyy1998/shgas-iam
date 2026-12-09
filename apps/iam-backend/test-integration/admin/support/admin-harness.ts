import { mock } from "bun:test";
import { randomUUID } from "node:crypto";
import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import {
  createAdminAuthorizationPolicy,
  createHrAdministrationScopeResolver,
} from "@backend/directory/authorization/admin";
import { createSessionKernel } from "@backend/identity/session-kernel";
import {
  createSubjectAccessOperations,
  createSubjectAccessStore,
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
} from "@backend/identity/subject-access";
import type { DbClient, DbTransaction } from "@backend/platform/db";
import { employments } from "@backend/platform/db/schema/public";
import { roleAssignments } from "@backend/platform/db/schema/role-assignments";
import { useDrizzlePostgresTestHarness } from "@backend/platform/db/testing";
import {
  seedClient,
  seedEmployment,
  seedPosition,
  seedRole,
  seedRoleAssignment,
  seedUser,
} from "@backend/platform/db/testing/seed";
import { createAdminApiComposition, createAdminDirectoryCommandDependencies } from "@backend/surfaces/admin/bootstrap";
import { readAdminApiEnv } from "@backend/surfaces/admin/env";
import { EmploymentStatus, RoleAssignmentTargetType } from "@iam/contracts-core";
import { SYSTEM_CONFIG_DEFAULTS } from "@iam/contracts-directory";
import { useExclusiveRedisTestHarness } from "@iam/test-support/bun-redis";
import { createUserDocumentSourceConsumer } from "./user-document-workflow";

type DirectoryCommandOptions = Parameters<typeof createAdminDirectoryCommandDependencies>[0];

export function createTestSourceCommandDependencies({
  sourceDb,
  clock,
  enqueueRebuildJobs,
  warn = mock(() => undefined),
  organizationDocumentJobProducer = { enqueueOutboxEntries: async () => ({ enqueued: 0 }) },
}: {
  sourceDb: DirectoryCommandOptions["db"];
  clock: DirectoryCommandOptions["clock"];
  enqueueRebuildJobs: Parameters<typeof createUserDocumentSourceConsumer>[1];
  warn?: DirectoryCommandOptions["logger"]["warn"];
  organizationDocumentJobProducer?: DirectoryCommandOptions["organizationDocumentJobProducer"];
}) {
  return createAdminDirectoryCommandDependencies({
    db: sourceDb,
    clock,
    logger: { warn },
    organizationDocumentJobProducer,
    jobProducer: createUserDocumentSourceConsumer(sourceDb, enqueueRebuildJobs, clock),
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

  return async (options?: {
    wrapDatabaseUrl?: (databaseUrl: string) => Promise<{ url: string; close: () => Promise<void> }>;
  }) => {
    const pg = getPostgres();
    const redisHarness = getRedis();
    const {
      clients: { redis },
    } = await redisHarness.openScope("admin-api", ["redis"]);
    const wrapped = options?.wrapDatabaseUrl ? await options.wrapDatabaseUrl(pg.databaseUrl) : undefined;
    if (wrapped) redisHarness.registerStopExecutor(wrapped.close);
    const overrides = {
      IAM_ADMIN_API_DATABASE_URL: wrapped?.url ?? pg.databaseUrl,
      IAM_ADMIN_API_REDIS_URL: redisHarness.url,
      IAM_ADMIN_API_SESSION_KERNEL_NAMESPACE: `iam:test:admin-api:${randomUUID()}:`,
      IAM_ADMIN_API_ADMIN_CLIENT_CODES: "iam-admin",
      IAM_ADMIN_API_LOG_LEVEL: "silent",
    };
    const env = readAdminApiEnv({ ...process.env, ...overrides });
    const { app, close } = await createAdminApiComposition({ env });
    redisHarness.registerStopExecutor(close);

    const store = createSubjectAccessStore({ db: pg.db, redis });
    const kernel = createSessionKernel<SubjectAccessOperation>({
      redis,
      ...env.sessionKernel,
      readSessionTtls: async () => SYSTEM_CONFIG_DEFAULTS.session,
      assertOperationActive: requireSubjectAccessOperation,
    });
    const operations = createSubjectAccessOperations({
      store,
    });
    async function signIn(user: Awaited<ReturnType<typeof seedUser>>) {
      const subjectIdentifier = user.subjectIdentifier;
      const { bearer } = await operations.run(async (operation) => {
        const subjectContext = await operation.acquireForLogin(subjectIdentifier);
        return await kernel.forOperation(operation).createUserSession({
          subjectIdentifier,
          subjectContext,
          amr: ["pwd"],
        });
      });
      return { Client: "iam-admin", Cookie: `global_session=${bearer}` };
    }

    return { app, db: pg.db, redis, signIn };
  };
}
