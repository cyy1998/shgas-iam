import { createRoleAssignmentResolver } from "@backend/directory/assignment-resolution/role-assignment";
import { createEndEmployment } from "@backend/directory/employment/admin-commands";
import { createOrganizationDocumentWriteResources } from "@backend/documents/jobs/documents/organization/write-resources";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import type { Database } from "@backend/platform/db";
import { relations } from "@backend/platform/db/relations";
import type { CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { logger } from "@backend/surfaces/admin/lib/logger";
import { createTrpcMiddlewares } from "@backend/surfaces/admin/routes/trpc/_middleware";
import env from "@backend/surfaces/admin/runtime-env";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.context";
import { createAdminAuthorizationPolicy } from "@backend/surfaces/admin/services/admin-authorization/admin-authorization.policy";
import { createHrAdministrationScopeResolver } from "@backend/surfaces/admin/services/admin-authorization/hr-administration-scope.resolver";
import { createAdminAuditService } from "@backend/surfaces/admin/services/audit/audit.service";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createAdminApiRepositories } from "./repositories";
import { createAdminApiRouteComposition } from "./routes";
import { createAdminApiRuntime } from "./runtime/create-runtime";
import { createAdminApiServices } from "./services";
import { createAdminApiSession } from "./session";
import { createAdminApiUnitOfWork } from "./tx";
import { createAdminApiUseCases } from "./use-cases";
import { createEndEmploymentDependencies } from "./use-cases/end-employment";

export interface AdminApiComposition {
  env: typeof env;
  logger: typeof logger;
  runtime: ReturnType<typeof createAdminApiRuntime>;
  session: ReturnType<typeof createAdminApiSession>;
  repositories: ReturnType<typeof createAdminApiRepositories>;
  roleAssignmentResolver: ReturnType<typeof createRoleAssignmentResolver>;
  auditService: ReturnType<typeof createAdminAuditService>;
  authorizationPolicy: ReturnType<typeof createAdminAuthorizationPolicy>;
  userDocumentQueue: ReturnType<typeof createUserDocumentWriteResources>["queue"];
  userDocumentJobProducer: ReturnType<typeof createUserDocumentWriteResources>["jobProducer"];
  organizationDocumentWrites: ReturnType<typeof createOrganizationDocumentWriteResources>;
  unitOfWork: ReturnType<typeof createAdminApiUnitOfWork>;
  services: ReturnType<typeof createAdminApiServices>;
  useCases: ReturnType<typeof createAdminApiUseCases>;
  routes: CreateAppOptions["routes"];
  middlewares: CreateAppOptions["middlewares"];
  close: () => Promise<void>;
}

export interface CreateAdminApiCompositionOptions {
  db?: Database;
  env?: typeof env;
  logger?: typeof logger;
}

export async function createAdminApiComposition(
  options: CreateAdminApiCompositionOptions = {},
): Promise<AdminApiComposition> {
  const compositionEnv = options.env ?? env;
  const compositionLogger = options.logger ?? logger;
  const cleanups: Array<() => void | Promise<void>> = [];
  let closing: Promise<void> | undefined;

  function close() {
    closing ??= (async () => {
      const results = await Promise.allSettled(cleanups.map(async (cleanup) => cleanup()));
      const failures = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
      if (failures.length) throw new AggregateError(failures, "Admin API resource shutdown failed");
    })();
    return closing;
  }

  try {
    let compositionDb = options.db;
    if (!compositionDb) {
      const pg = postgres(compositionEnv.databaseUrl, { connection: { application_name: "iam-admin-api" } });
      cleanups.push(() => pg.end({ timeout: 5 }));
      compositionDb = drizzle({ client: pg, relations });
    }
    const redis = createOwnedRedisClient(compositionEnv.redis);
    cleanups.push(() => redis.disconnect());
    redis.on("error", (error) =>
      compositionLogger.warn(
        { event: "admin.redis.connection_failed", errorType: error.name },
        "Redis connection failed",
      ),
    );
    const runtime = createAdminApiRuntime({ env: compositionEnv, logger: compositionLogger, redis });
    const session = createAdminApiSession({ runtime, db: compositionDb });
    const roleAssignmentResolver = createRoleAssignmentResolver(compositionDb);
    const hrAdministrationScopeResolver = createHrAdministrationScopeResolver({
      db: compositionDb,
      roleAssignmentResolver,
    });
    const repositories = createAdminApiRepositories(compositionDb);
    const auditService = createAdminAuditService({ auditRepository: repositories.audit });
    const authorizationPolicy = createAdminAuthorizationPolicy({
      hrAdministrationScopeResolver,
      logger: runtime.logger,
    });
    const userDocumentWrites = createUserDocumentWriteResources({
      redis: runtime.config.env.redis,
      logger: runtime.logger,
    });
    cleanups.push(userDocumentWrites.close);
    const userDocumentQueue = userDocumentWrites.queue;
    const userDocumentJobProducer = userDocumentWrites.jobProducer;
    const organizationDocumentWrites = createOrganizationDocumentWriteResources({
      redis: runtime.config.env.redis,
      logger: runtime.logger,
    });
    cleanups.push(organizationDocumentWrites.close);
    const unitOfWork = createAdminApiUnitOfWork({
      db: compositionDb,
      logger: runtime.afterCommitLogger,
      userDocumentJobProducer,
      organizationDocumentJobProducer: organizationDocumentWrites.jobProducer,
      clock: runtime.clock,
    });
    const services = createAdminApiServices({
      db: compositionDb,
      auditService,
      roleAssignmentResolver,
      repositories,
      runtime,
      session,
      unitOfWork,
    });
    const useCases = createAdminApiUseCases({
      clock: runtime.clock,
      endEmployment: createEndEmployment(
        createEndEmploymentDependencies({
          db: compositionDb,
          logger: runtime.afterCommitLogger,
          jobProducer: userDocumentJobProducer,
          clock: runtime.clock,
        }),
      ),
      sessionRevocation: session.revocation,
      subjectAccessLifecycle: session.subjectAccessLifecycle,
      unitOfWork,
      userReader: repositories.user,
    });
    const db = compositionDb;
    const routeComposition = createAdminApiRouteComposition({
      auditService,
      runtime,
      services,
      useCases,
      verifyDatabase: () => db.execute(sql`SELECT 1`),
    });

    return {
      close,
      env: compositionEnv,
      logger: compositionLogger,
      runtime,
      session,
      repositories,
      roleAssignmentResolver,
      auditService,
      authorizationPolicy,
      userDocumentQueue,
      userDocumentJobProducer,
      organizationDocumentWrites,
      unitOfWork,
      services,
      useCases,
      routes: routeComposition.routes,
      middlewares: {
        "./src/routes/trpc/_middleware.ts": {
          default: createTrpcMiddlewares(
            services.rootSecurity.authentication,
            createAdminAuthorizationContextHandler(authorizationPolicy),
          ),
        },
      },
    };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Admin API composition and cleanup failed");
    }
    throw error;
  }
}
