import process from "node:process";
import {
  type AdminAuditService,
  createAdminAuditService,
  createAdminAuditWriter,
  createAuditRepository,
} from "@backend/directory/admin/audit";
import type { AdminSourceCommandDeps } from "@backend/directory/admin/source-command";
import {
  createRoleAssignmentResolver,
  type RoleAssignmentResolver,
} from "@backend/directory/assignment-resolution/role-assignment";
import {
  createAdminAuthorizationPolicy,
  createHrAdministrationScopeResolver,
} from "@backend/directory/authorization/admin";
import { createAdminClientCommands } from "@backend/directory/client/admin-commands";
import { createAdminClientQueries, createClientRepository } from "@backend/directory/client/admin-queries";
import {
  createClientAdmissionRepository,
  createClientAdmissionService,
} from "@backend/directory/client/admission-admin";
import {
  type ClientSsoServiceDeps,
  createClientSsoRepository,
  createClientSsoService,
} from "@backend/directory/client/sso-admin";
import { createCustomAttributeDefinitionCommands } from "@backend/directory/custom-attribute/admin-commands";
import {
  createCustomAttributeDefinitionQueries,
  createCustomAttributeRepository,
} from "@backend/directory/custom-attribute/admin-queries";
import { createDelegationService } from "@backend/directory/delegation";
import {
  createChangeEmploymentAvailabilityUseCase,
  createCreateEmploymentUseCase,
  createEndEmployment,
  createManagePrimaryEmploymentUseCase,
  createTransferEmploymentUseCase,
  createUpdateEmploymentUseCase,
} from "@backend/directory/employment/admin-commands";
import { createEmploymentRepository, createEmploymentService } from "@backend/directory/employment/admin-queries";
import { createOrganizationCommands } from "@backend/directory/organization/admin-commands";
import { createOrganizationQueries, createOrganizationRepository } from "@backend/directory/organization/admin-queries";
import {
  createCreateOrganizationResponsibilityAssignmentUseCase,
  createManageOrganizationResponsibilityAssignmentLifecycleUseCase,
} from "@backend/directory/organization-responsibility/admin-commands";
import {
  createOrganizationResponsibilityRepository,
  createOrganizationResponsibilityService,
} from "@backend/directory/organization-responsibility/admin-queries";
import { createPositionCommands } from "@backend/directory/position/admin-commands";
import { createPositionQueries, createPositionRepository } from "@backend/directory/position/admin-queries";
import { createRoleCommands } from "@backend/directory/role/admin-commands";
import { createRoleQueries, createRoleRepository } from "@backend/directory/role/admin-queries";
import type { OrganizationDocumentSourceChange } from "@backend/directory/source-changes";
import { type AdminUserQueryDeps, createAdminUserQueries } from "@backend/directory/user/admin-queries";
import { createUserFacts, type UserFacts } from "@backend/directory/user/facts";
import {
  type CreateOrganizationDocumentInvalidationInput,
  createOrganizationDocumentInvalidation,
} from "@backend/documents/core/organization/producer";
import { createApplicationAdmissionEvaluator } from "@backend/documents/core/user/admission";
import {
  type CreateUserDocumentInvalidationDeps,
  createUserDocumentInvalidation,
} from "@backend/documents/core/user/producer";
import { UserDocumentFilterSchema } from "@backend/documents/core/user/query";
import { createOrganizationDocumentWriteResources } from "@backend/documents/jobs/documents/organization/write-resources";
import { createUserDocumentWriteResources } from "@backend/documents/jobs/documents/user/write-resources";
import {
  type AdminUserCommandDeps,
  type bindResignationParticipants,
  createAdminUserCommands,
  createResignUser,
} from "@backend/identity/account-lifecycle/admin-commands";
import { createAdminAccountQueries } from "@backend/identity/account-lifecycle/admin-queries";
import { type ClientSnapshotsOptions, createClientSnapshots } from "@backend/identity/client-snapshot/composition";
import { createGenericClientCacheInvalidation } from "@backend/identity/client-snapshot/generic-cache";
import { createLoginRestriction, type LoginRestriction } from "@backend/identity/login-restriction/login-restriction";
import { createRedisLoginRestrictionStore } from "@backend/identity/login-restriction/redis-login-restriction-store";
import { createSessionKernel, type SessionKernel } from "@backend/identity/session-kernel";
import {
  createAdminLifecycleRevocation,
  createAdminRootResolver,
  createAdminSessionCommands,
} from "@backend/identity/session-management/admin-commands";
import {
  createAdminSessionInventory,
  createAdminSessionQueries,
} from "@backend/identity/session-management/admin-queries";
import {
  requireSubjectAccessOperation,
  type SubjectAccessOperation,
  type SubjectAccessOperationBarrierPort,
} from "@backend/identity/subject-access";
import { createSubjectAccessLifecycle } from "@backend/identity/subject-access/lifecycle";
import { createRedisSubjectAccessBarrier } from "@backend/identity/subject-access/redis";
import { createSubjectAccessRuntime } from "@backend/identity/subject-access/session-kernel";
import {
  createOwnedDatabase,
  type Database,
  type DbClient,
  type DbTransaction,
  verifyDatabaseConnection,
} from "@backend/platform/db";
import { type AuditLogWriter, createAuditRepository as createAuditWriterRepository } from "@backend/platform/db/audit";
import { createClientSnapshotRepository } from "@backend/platform/db/client-snapshot";
import { createSubjectAccessTransitionRepository } from "@backend/platform/db/subject-access-transition";
import createApp, { type CreateAppOptions } from "@backend/platform/http/core/create-app";
import { createRouter } from "@backend/platform/http/core/create-router";
import { createLogger, LoggerSourceApp } from "@backend/platform/runtime/logger";
import { createPasswordHasher } from "@backend/platform/runtime/password-hasher";
import { createOwnedRedisClient } from "@backend/platform/runtime/redis/connection";
import { createRuntimeClock, createRuntimeRandom } from "@backend/platform/runtime/runtime-primitives";
import { type AfterCommitLoggerPort, createSourceUnitOfWork, type SourceTx } from "@backend/platform/unit-of-work";
import { createAdminTrpcOperationSurface } from "@backend/surfaces/admin/lib/admin-trpc-operation.surface";
import { createAdminAuthorizationContextHandler } from "@backend/surfaces/admin/middlewares/admin-authorization.context";
import {
  type CreateAdminRootAuthenticationHandlersDeps,
  createAdminRootAuthenticationHandlers,
} from "@backend/surfaces/admin/middlewares/authentication.handler";
import { createAuditAdapter } from "@backend/surfaces/admin/routes/admin/audit/audit.adapter";
import { createAdminAuthorizationAdapter } from "@backend/surfaces/admin/routes/admin/authorization/authorization.adapter";
import { createClientAdapter } from "@backend/surfaces/admin/routes/admin/client/client.adapter";
import { createClientAdmissionAdapter } from "@backend/surfaces/admin/routes/admin/client-admission/client-admission.adapter";
import { createClientSsoAdapter } from "@backend/surfaces/admin/routes/admin/client-sso/client-sso.adapter";
import { createCustomAttributeAdapter } from "@backend/surfaces/admin/routes/admin/custom-attribute/custom-attribute.adapter";
import { createDelegationAdapter } from "@backend/surfaces/admin/routes/admin/delegation/delegation.adapter";
import { createEmploymentAdapter } from "@backend/surfaces/admin/routes/admin/employment/employment.adapter";
import { createOrganizationAdapter } from "@backend/surfaces/admin/routes/admin/organization/organization.adapter";
import { createOrganizationResponsibilityAdapter } from "@backend/surfaces/admin/routes/admin/organization-responsibility/organization-responsibility.adapter";
import { createPositionAdapter } from "@backend/surfaces/admin/routes/admin/position/position.adapter";
import { createRoleAdapter } from "@backend/surfaces/admin/routes/admin/role/role.adapter";
import { createSessionManagementAdapter } from "@backend/surfaces/admin/routes/admin/session-management/session-management.adapter";
import { createUserAdapter } from "@backend/surfaces/admin/routes/admin/user/user.adapter";
import { createTrpcMiddlewares } from "@backend/surfaces/admin/routes/trpc/_middleware";
import { createTrpcRoute } from "@backend/surfaces/admin/routes/trpc/trpc.index";
import { createAdminRouter } from "@backend/surfaces/admin/trpc/routers/admin";
import { createAppRouter } from "@backend/surfaces/admin/trpc/trpc.router";
import { OK, SERVICE_UNAVAILABLE } from "@iam/contracts-core/http";
import appConfig from "./app.config";
import { type Env, parseAdminApiEnv } from "./env";

export interface CreateAdminApiCompositionOptions {
  db?: Database;
  env?: Env;
  logger?: ReturnType<typeof createLogger>;
}

export async function createAdminApiComposition(options: CreateAdminApiCompositionOptions = {}) {
  const compositionEnv = options.env ?? parseAdminApiEnv();
  const compositionLogger =
    options.logger ??
    createLogger({
      nodeEnv: compositionEnv.nodeEnv,
      logLevel: compositionEnv.log.level,
      logFormat: compositionEnv.log.format,
      sourceApp: LoggerSourceApp.AdminApi,
    });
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
      const owned = createOwnedDatabase(compositionEnv.databaseUrl, {
        connection: { application_name: "iam-admin-api" },
      });
      cleanups.push(owned.close);
      compositionDb = owned.db;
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
      redis: compositionEnv.redis,
      logger: runtime.logger,
    });
    cleanups.push(userDocumentWrites.close);
    const userDocumentJobProducer = userDocumentWrites.jobProducer;
    const organizationDocumentWrites = createOrganizationDocumentWriteResources({
      redis: compositionEnv.redis,
      logger: runtime.logger,
    });
    cleanups.push(organizationDocumentWrites.close);
    const source = createAdminDirectoryCommandDependencies({
      db: compositionDb,
      logger: runtime.logger,
      jobProducer: userDocumentJobProducer,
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
      source,
    });
    const useCases = createAdminApiCommands({
      source,
      sessionRevocation: services.rootSecurity.lifecycleRevocation,
      subjectAccessLifecycle: session.subjectAccessLifecycle,
      userReader: repositories.user,
    });
    const db = compositionDb;
    const routeComposition = createAdminApiRouteComposition({
      auditService,
      runtime,
      services,
      useCases,
      verifyDatabase: () => verifyDatabaseConnection(db),
    });

    const middlewares = {
      "./src/routes/trpc/_middleware.ts": {
        default: createTrpcMiddlewares(
          services.rootSecurity.authentication,
          createAdminAuthorizationContextHandler(authorizationPolicy),
        ),
      },
    };
    const app = createApp(appConfig, {
      env: compositionEnv,
      logger: compositionLogger,
      routes: routeComposition.routes,
      middlewares,
    });
    return { app, close, env: compositionEnv, logger: compositionLogger, repositories, runtime, session };
  } catch (error) {
    try {
      await close();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], "Admin API composition and cleanup failed");
    }
    throw error;
  }
}

export async function startAdminApi() {
  const { app, close, env, logger } = await createAdminApiComposition();
  const server = await bind();
  const stopped = new Promise<void>((resolve) => {
    process.once("SIGINT", () => resolve());
    process.once("SIGTERM", () => resolve());
  });
  logger.info(
    { event: "admin.api.started", port: server.port },
    `server: http://${env.hostname ?? "localhost"}:${server.port}`,
  );
  await stopped;

  const drainDeadline = setTimeout(() => void server.stop(true), 5_000);
  try {
    await server.stop(false);
  } finally {
    clearTimeout(drainDeadline);
    await close();
  }
  process.exit(0);

  async function bind() {
    try {
      return Bun.serve({ hostname: env.hostname, port: env.port, fetch: app.fetch });
    } catch (error) {
      try {
        await close();
      } catch (cleanupError) {
        throw new AggregateError([error, cleanupError], "Admin API listen and cleanup failed");
      }
      throw error;
    }
  }
}

function generateRandomPassword(length = 8) {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let result = "";
  for (let i = 0; i < length; i++) {
    result += chars.charAt(Math.floor(Math.random() * chars.length));
  }
  return result;
}

function createAdminApiRuntime(options: {
  env: Env;
  logger: ReturnType<typeof createLogger>;
  redis: ReturnType<typeof createOwnedRedisClient>;
}) {
  const { env: runtimeEnv, logger: runtimeLogger, redis: runtimeRedis } = options;
  return {
    logger: runtimeLogger,
    redis: runtimeRedis,
    passwordHasher: createPasswordHasher(runtimeEnv.passwordHashRounds),
    random: { ...createRuntimeRandom(), password: generateRandomPassword },
    clock: createRuntimeClock(),
    config: runtimeEnv,
    clientCache: createGenericClientCacheInvalidation({ redis: runtimeRedis }),
  };
}

type AdminApiRuntimePorts = ReturnType<typeof createAdminApiRuntime>;

interface CreateAdminApiSessionOptions {
  runtime: AdminApiRuntimePorts;
  db: DbClient;
}

function createAdminApiSession(options: CreateAdminApiSessionOptions) {
  const loginRestriction = createLoginRestriction({
    clock: options.runtime.clock,
    random: options.runtime.random,
    store: createRedisLoginRestrictionStore({
      redis: options.runtime.redis,
    }),
  });
  const subjectAccess = createRedisSubjectAccessBarrier(options.runtime);
  const sessionKernel = createSessionKernel<SubjectAccessOperation>({
    redis: options.runtime.redis,
    ...options.runtime.config.sessionKernel,
    assertOperationActive: requireSubjectAccessOperation,
  });
  const runtime = createSubjectAccessRuntime(sessionKernel, subjectAccess);
  const subjectAccessLifecycle = createSubjectAccessLifecycle({
    barrier: subjectAccess,
    logger: options.runtime.logger,
    random: options.runtime.random,
    transitionIntent: createSubjectAccessTransitionRepository(options.db),
  });

  return {
    kernel: sessionKernel,
    runtime,
    loginRestriction,
    subjectAccess,
    subjectAccessLifecycle,
  };
}

type AdminApiSession = ReturnType<typeof createAdminApiSession>;

export interface RootSecurityCompositionOptions {
  kernel: SessionKernel<SubjectAccessOperation>;
  barrier: SubjectAccessOperationBarrierPort;
  user: Omit<AdminUserCommandDeps, "sessionRevocation" | "resetPasswordSessionEffect"> &
    AdminUserQueryDeps & {
      userRepository: UserFacts;
    };
  sessions: {
    audit: AuditLogWriter;
    logger: { error: AfterCommitLoggerPort["error"] };
    users: UserFacts;
    loginRestrictions: LoginRestriction;
  };
  config: CreateAdminRootAuthenticationHandlersDeps["config"];
}

/** Authentication and management use the same root session generation. */
export function createRootSecurityComposition(
  options: RootSecurityCompositionOptions,
  { operations, revocation } = createSubjectAccessRuntime(options.kernel, options.barrier),
) {
  const { audit, logger, loginRestrictions, users } = options.sessions;
  const lifecycleRevocation = createAdminLifecycleRevocation(revocation, logger);
  const sessionCommands = createAdminSessionCommands({
    ...revocation,
    ...users,
    ...loginRestrictions,
    ...audit,
    logger,
  });
  const sessionManagement = {
    revokeSessions: sessionCommands.revokeSessions,
    releaseLoginRestriction: sessionCommands.releaseLoginRestriction,
    ...createAdminSessionQueries({
      ...users,
      ...loginRestrictions,
      listPrincipalSessions: createAdminSessionInventory(options.kernel, operations),
    }),
  };
  const userCommands = createAdminUserCommands({
    ...options.user,
    sessionRevocation: lifecycleRevocation,
    resetPasswordSessionEffect: sessionCommands.resetPasswordSessionEffect,
  });
  const userQueries = createAdminUserQueries(options.user);
  const accountQueries = createAdminAccountQueries({
    getUserDetailForAdmin: userQueries.getUserDetailForAdmin,
    getUserBySubjectIdentifierForPermittedAdmin:
      options.user.userRepository.getUserBySubjectIdentifierForPermittedAdmin,
  });
  const user = { ...userQueries, ...userCommands };
  const authentication = createAdminRootAuthenticationHandlers({
    subjectAccess: operations,
    userService: accountQueries,
    config: options.config,
    resolveRoot: createAdminRootResolver(options.kernel),
  });
  return { authentication, operations, revocation, lifecycleRevocation, sessionManagement, user };
}

export function createClientAdmissionManagement(
  options: {
    db: Database;
    adminClientCodes: readonly string[];
    invalidation: { invalidateClient: ClientSsoServiceDeps["invalidateRuntimeSnapshot"] };
    logger: AfterCommitLoggerPort;
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  return createClientAdmissionService({
    client: createClientAdmissionRepository(options.db),
    evaluate: createApplicationAdmissionEvaluator(options.db).evaluate,
    validateFilter(input) {
      const parsed = UserDocumentFilterSchema.safeParse(input);
      return parsed.success ? parsed.data : undefined;
    },
    adminClientCodes: options.adminClientCodes,
    invalidateRuntimeSnapshot: options.invalidation.invalidateClient,
    logger: options.logger,
    uow,
  });
}

export function createClientSsoManagement(
  options: {
    db: Database;
    logger: AfterCommitLoggerPort;
    invalidation: { invalidateClient: ClientSsoServiceDeps["invalidateRuntimeSnapshot"] };
    sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  return createClientSsoService({
    sessionTermination: options.sessionTermination,
    client: createClientSsoRepository(options.db),
    uow,
    invalidateRuntimeSnapshot: options.invalidation.invalidateClient,
    logger: options.logger,
  });
}

export function createClientSsoSnapshotManagement(
  options: {
    db: Database;
    clientCache: ReturnType<typeof createGenericClientCacheInvalidation>;
    redis: ClientSnapshotsOptions["redis"];
    logger: AfterCommitLoggerPort;
    sessionTermination?: ClientSsoServiceDeps["sessionTermination"];
  },
  uow = createSourceUnitOfWork(options.db, options.logger),
) {
  const snapshots = createClientSnapshots({
    redis: options.redis,
    source: createClientSnapshotRepository(options.db),
  });
  const genericClients = createClientRepository(options.db);
  const invalidation = {
    async invalidateClient(clientCode: string) {
      const results = await Promise.allSettled([
        snapshots.invalidateClient(clientCode),
        (async () => {
          const client = await genericClients.getAnyClientByCode(clientCode);
          if (client) await options.clientCache.invalidateClient(client);
        })(),
      ]);
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    },
  };
  return {
    management: createClientSsoManagement(
      {
        ...options,
        invalidation,
      },
      uow,
    ),
    snapshots,
  };
}

export function createAdminApiRepositories(client: DbClient) {
  return {
    audit: createAuditRepository(client),
    client: createClientRepository(client),
    customAttribute: createCustomAttributeRepository(client),
    employment: createEmploymentRepository(client),
    organization: createOrganizationRepository(client),
    organizationResponsibility: createOrganizationResponsibilityRepository(client),
    position: createPositionRepository(client),
    role: createRoleRepository(client),
    user: createUserFacts(client),
  };
}

export type AdminApiRepositories = ReturnType<typeof createAdminApiRepositories>;

export function createAdminSourceCommandDependencies(options: {
  db: Database;
  logger: AfterCommitLoggerPort;
  jobProducer: CreateUserDocumentInvalidationDeps["jobProducer"];
  clock: CreateUserDocumentInvalidationDeps["clock"];
}): AdminSourceCommandDeps {
  const { db, logger, jobProducer, clock } = options;
  return {
    clock,
    uow: createSourceUnitOfWork(db, logger),
    async recordUserDocumentChanges(tx, changes) {
      await createUserDocumentInvalidation({ db: tx.db, jobProducer, lifecycle: tx, clock }).recordChanges(changes);
    },
  };
}

export function createAdminDirectoryCommandDependencies(
  options: Parameters<typeof createAdminSourceCommandDependencies>[0] & {
    organizationDocumentJobProducer: CreateOrganizationDocumentInvalidationInput["jobProducer"];
  },
) {
  return {
    ...createAdminSourceCommandDependencies(options),
    async recordOrganizationDocumentChanges(tx: SourceTx, changes: readonly OrganizationDocumentSourceChange[]) {
      await createOrganizationDocumentInvalidation({
        db: tx.db as DbTransaction,
        jobProducer: options.organizationDocumentJobProducer,
        lifecycle: tx,
        clock: options.clock,
      }).recordChanges(changes);
    },
  };
}

type ResignUserDeps = Parameters<typeof createResignUser>[0];

export function createAdminApiCommands(
  options: {
    source: AdminSourceCommandDeps;
    sessionRevocation: ResignUserDeps["sessionRevocation"];
    subjectAccessLifecycle: ResignUserDeps["subjectAccessLifecycle"];
    userReader: ResignUserDeps["userReader"];
  },
  bindResignation?: typeof bindResignationParticipants,
) {
  return {
    employment: {
      changeEmploymentAvailability: createChangeEmploymentAvailabilityUseCase(options.source),
      createEmployment: createCreateEmploymentUseCase(options.source),
      endEmployment: createEndEmployment(options.source),
      managePrimaryEmployment: createManagePrimaryEmploymentUseCase(options.source),
      resignUser: createResignUser(
        {
          ...options.source,
          userReader: options.userReader,
          sessionRevocation: options.sessionRevocation,
          subjectAccessLifecycle: options.subjectAccessLifecycle,
        },
        bindResignation,
      ),
      transferEmployment: createTransferEmploymentUseCase(options.source),
      updateEmployment: createUpdateEmploymentUseCase(options.source),
    },
    organizationResponsibility: {
      createAssignment: createCreateOrganizationResponsibilityAssignmentUseCase(options.source),
      manageAssignmentLifecycle: createManageOrganizationResponsibilityAssignmentLifecycleUseCase(options.source),
    },
  };
}

export type AdminApiCommands = ReturnType<typeof createAdminApiCommands>;

interface CreateAdminApiServicesOptions {
  db: Database;
  auditService: AuditLogWriter;
  roleAssignmentResolver: RoleAssignmentResolver;
  runtime: AdminApiRuntimePorts;
  repositories: AdminApiRepositories;
  session: AdminApiSession;
  source: ReturnType<typeof createAdminDirectoryCommandDependencies>;
}

function createAdminApiServices(options: CreateAdminApiServicesOptions) {
  const { roleAssignmentResolver, runtime, repositories, session, source } = options;
  const rootSecurity = createRootSecurityComposition(
    {
      kernel: session.kernel,
      barrier: session.subjectAccess,
      config: { allowedClientCodes: runtime.config.auth.adminClientCodes },
      sessions: {
        audit: options.auditService,
        loginRestrictions: session.loginRestriction,
        logger: runtime.logger,
        users: repositories.user,
      },
      user: {
        userRepository: repositories.user,
        customAttributeDefinitions: repositories.customAttribute,
        employmentRepository: repositories.employment,
        roleAssignmentResolver,
        roleRepository: repositories.role,
        passwordHasher: runtime.passwordHasher,
        random: runtime.random,
        subjectAccessLifecycle: session.subjectAccessLifecycle,
        uow: source.uow,
        recordUserDocumentChanges: source.recordUserDocumentChanges,
      },
    },
    session.runtime,
  );

  const clientSso = createClientSsoSnapshotManagement({
    clientCache: runtime.clientCache,
    db: options.db,
    redis: runtime.redis,
    logger: runtime.logger,
    sessionTermination: {
      async revokeClientSessions(clientCode) {
        const result = await rootSecurity.revocation.revokeClientSessions(clientCode);
        if (result.unfinished.length > 0) throw new Error("Client session termination was not confirmed");
        return result;
      },
    },
  });
  const clientService = {
    ...createAdminClientQueries(repositories.client),
    ...createAdminClientCommands({
      clientRepository: repositories.client,
      ...runtime.clientCache,
      invalidateRuntimeSnapshot: clientSso.snapshots.invalidateClient,
      logger: runtime.logger,
      saveClientDetails: clientSso.management.save,
      deleteClient: clientSso.management.deleteClient,
      uow: source.uow,
    }),
  };

  const organizationResponsibilityService = createOrganizationResponsibilityService({
    repository: repositories.organizationResponsibility,
  });

  const employmentService = createEmploymentService({
    employmentRepository: repositories.employment,
    roleAssignmentResolver,
    roleRepository: repositories.role,
  });

  return {
    delegation: createDelegationService({
      db: options.db,
      recordAudit: async (tx, event) => {
        await createAdminAuditWriter(createAuditWriterRepository(tx)).recordAuditLog(event);
      },
    }),
    client: clientService,
    clientAdmission: createClientAdmissionManagement(
      {
        db: options.db,
        adminClientCodes: runtime.config.auth.adminClientCodes,
        invalidation: clientSso.snapshots,
        logger: runtime.logger,
      },
      source.uow,
    ),
    clientSso: clientSso.management,
    customAttribute: {
      ...createCustomAttributeDefinitionQueries(repositories.customAttribute),
      ...createCustomAttributeDefinitionCommands(source),
    },
    employment: employmentService,
    organization: {
      ...createOrganizationQueries({
        organizationRepository: repositories.organization,
        customAttributeDefinitions: repositories.customAttribute,
        responsibilityReader: repositories.organizationResponsibility,
      }),
      ...createOrganizationCommands({ ...source, organizationRepository: repositories.organization }),
    },
    organizationResponsibility: organizationResponsibilityService,
    position: {
      ...createPositionQueries({
        positionRepository: repositories.position,
        customAttributeDefinitions: repositories.customAttribute,
      }),
      ...createPositionCommands(source),
    },
    role: {
      ...createRoleQueries(repositories.role),
      ...createRoleCommands(source),
    },
    rootSecurity,
    sessionManagement: rootSecurity.sessionManagement,
    user: rootSecurity.user,
  };
}

type AdminApiServices = ReturnType<typeof createAdminApiServices>;

interface CreateAdminApiRoutesOptions {
  auditService: AdminAuditService;
  runtime: AdminApiRuntimePorts;
  services: AdminApiServices;
  useCases: AdminApiCommands;
  verifyDatabase: () => Promise<unknown>;
}

export function createAdminApiRouteComposition(options: CreateAdminApiRoutesOptions) {
  const { auditService, runtime, services, useCases } = options;

  const authorizationAdapter = createAdminAuthorizationAdapter();
  const delegationAdapter = createDelegationAdapter({ delegationService: services.delegation });
  const auditAdapter = createAuditAdapter({ auditService });
  const clientAdapter = createClientAdapter({ clientService: services.client });
  const employmentAdapter = createEmploymentAdapter({
    changeEmploymentAvailability: useCases.employment.changeEmploymentAvailability,
    createEmployment: useCases.employment.createEmployment,
    endEmployment: useCases.employment.endEmployment,
    employmentService: services.employment,
    managePrimaryEmployment: useCases.employment.managePrimaryEmployment,
    resignUser: useCases.employment.resignUser,
    transferEmployment: useCases.employment.transferEmployment,
    updateEmployment: useCases.employment.updateEmployment,
  });
  const organizationAdapter = createOrganizationAdapter({
    organizationService: services.organization,
  });
  const organizationResponsibilityAdapter = createOrganizationResponsibilityAdapter({
    createAssignment: useCases.organizationResponsibility.createAssignment,
    manageAssignmentLifecycle: useCases.organizationResponsibility.manageAssignmentLifecycle,
    service: services.organizationResponsibility,
  });
  const positionAdapter = createPositionAdapter({
    positionService: services.position,
  });
  const roleAdapter = createRoleAdapter({ roleService: services.role });
  const sessionManagementAdapter = createSessionManagementAdapter({
    sessionManagementService: services.sessionManagement,
  });
  const userAdapter = createUserAdapter({
    random: runtime.random,
    userService: services.user,
  });

  const clientAdmissionAdapter = createClientAdmissionAdapter(services.clientAdmission);
  const clientSsoAdapter = createClientSsoAdapter(services.clientSso);
  const customAttributeAdapter = createCustomAttributeAdapter(services.customAttribute);
  const adminRouter = createAdminRouter({
    delegation: delegationAdapter.delegationAdminRouter,
    clientAdmission: clientAdmissionAdapter.trpc,
    clientSso: clientSsoAdapter.trpc,
    customAttribute: customAttributeAdapter.trpc,
    authorization: authorizationAdapter.authorizationAdminRouter,
    audit: auditAdapter.auditAdminRouter,
    client: clientAdapter.clientAdminRouter,
    employment: employmentAdapter.employmentAdminRouter,
    organization: organizationAdapter.organizationAdminRouter,
    organizationResponsibility: organizationResponsibilityAdapter.organizationResponsibilityAdminRouter,
    position: positionAdapter.positionAdminRouter,
    role: roleAdapter.roleAdminRouter,
    sessionManagement: sessionManagementAdapter.sessionManagementAdminRouter,
    user: userAdapter.userAdminRouter,
  });
  const appRouter = createAppRouter(adminRouter);

  const health = createRouter();
  health.get("/ready", async (c) => {
    try {
      await Promise.all([runtime.redis.ping(), options.verifyDatabase()]);
      return c.json({ status: "ok" }, OK);
    } catch {
      return c.json({ status: "unavailable" }, SERVICE_UNAVAILABLE);
    }
  });

  const routes: CreateAppOptions["routes"] = {
    "./src/routes/health/health.index.ts": { default: health },
    "./src/routes/trpc/trpc.index.ts": { default: createTrpcRoute(appRouter) },
  };

  return {
    appRouter,
    trpcOperationSurface: createAdminTrpcOperationSurface(appRouter),
    routes,
  };
}
